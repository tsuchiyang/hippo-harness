/** Read-only structural navigation. Only complete, authorized results enter the process caches. */
import { execFile } from 'node:child_process'
import { createHash, hash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstat, lstatSync, open, opendirSync, openSync, readSync, readdirSync, realpathSync, type BigIntStats } from 'node:fs'
import { createRequire } from 'node:module'
import { availableParallelism } from 'node:os'
import { join, posix, relative, resolve, toNamespacedPath } from 'node:path'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { hasSecrets, projectName, samePath, usualTextName } from './composition-files.ts'
import { localPath, safeText } from './continuity.ts'
import { HippoError } from './state.ts'
import { safeFileTarget } from './tool-admission.ts'
import { acquireMapWorkers, MapWorkerUnavailable, type PinnedEntry } from './project-map-pool.ts'

/** Read access and window ownership are live throughout an invocation. */
export interface ProjectionContext {
  cwd: string
  allowed: (rel: string) => boolean
  allowedBatch?: (paths: readonly string[]) => ReadonlySet<string>
  guard: () => void
  signal: AbortSignal
}
export interface OutlineEntry {
  line: number
  kind: 'function' | 'class' | 'interface' | 'type' | 'table' | 'id' | 'selector' | 'heading' | 'export'
  symbol: string
  signature: string
}
/** Full-file identity and bounded, task-independent structure. */
export interface FileOutline {
  path: string
  sha256: string
  lineCount: number
  bytes: number
  entries: OutlineEntry[]
  runtimeImports: string[]
  typeImports: string[]
  definedSymbols: string[]
  referencedTokens: Set<string>
  uiHooks: string[]
  lexicalTokens: Set<string>
  truncated: boolean
}
export interface HippoProjectMapArgs {
  seeds: string[]
  query_terms?: string[]
  include_tests?: boolean
  include_acceptance?: boolean
}
export interface ProjectMapResult {
  text: string
  seeds: string[]
  tierA: string[]
  tierB: string[]
  unitTests: string[]
  bytes: number
}

const INDEXER_VERSION = 'p4.1'
const mebibyte = 1024 * 1024
const fileLimit = 3000
const byName = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const outlineKey = (file: string, sha: string) => INDEXER_VERSION + ':' + sha + ':' + file
const outlines = new Map<string, FileOutline>()
const graphs = new Map<string, StaticGraph>()
const histories = new Map<string, HistoryCommit[]>()

function retain<T>(cache: Map<string, T>, key: string, value: T, limit: number) {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > limit) cache.delete(cache.keys().next().value!)
}
function check(ctx: ProjectionContext) {
  ctx.signal.throwIfAborted()
  ctx.guard()
}
function assertAllowed(ctx: ProjectionContext, name: string) {
  if (!ctx.allowed(name)) throw new HippoError('TRUST_DENIED', 'Workspace read permission denied.')
}
function grants(ctx: ProjectionContext, paths: string[]): ReadonlySet<string> {
  return ctx.allowedBatch ? ctx.allowedBatch(paths) : new Set(paths.filter(path => ctx.allowed(path)))
}
function checkedName(input: string) {
  if (typeof input !== 'string' || /^(?:[/\\]|[a-z]:)/iu.test(input) || input.split(/[/\\]/u).includes('..')) {
    throw new HippoError('PROJECTION_PATH', 'Use a project-relative file path.')
  }
  const name = input.replaceAll('\\', '/').split('/').filter(p => p && p !== '.').join('/')
  if (!projectName(name) || /[\p{Zl}\p{Zp}]/u.test(name) || hasSecrets(name)) throw new HippoError('PROJECTION_PATH', 'This project path is unavailable.')
  return name
}
const unavailable = () => new HippoError('PROJECTION_FILE', 'File unavailable. Use glob/list to check project paths.')
const largeSeed = () => new HippoError('PROJECTION_FILE', 'Seed exceeds the 1 MiB project map limit. Use hippo_outline to inspect its structure.')
const binary = () => new HippoError('PROJECTION_BINARY', 'Binary file; outline unavailable.')
const changed = () => new HippoError('PROJECTION_CHANGED', 'File changed during inspection. Retry the navigation request.')
function regular(info: BigIntStats | undefined): info is BigIntStats {
  return !!info && info.isFile() && info.nlink === 1n
}
function sameVersion(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false })
function checkDirectory(full: string) {
  if (!stat(full)?.isDirectory() || !samePath(realpathSync.native(full), resolve(full))) throw unavailable()
}
function diskName(ctx: ProjectionContext, name: string) {
  assertAllowed(ctx, name)
  if (process.platform !== 'win32' || !stat(join(ctx.cwd, name))) return name
  if (!safeFileTarget(ctx.cwd, name)) throw unavailable()
  const physical = realpathSync.native(join(ctx.cwd, name)), actual = relative(ctx.cwd, physical).replaceAll('\\', '/')
  if (actual.toLowerCase() !== name.toLowerCase()) throw unavailable()
  assertAllowed(ctx, actual)
  return actual
}
function openChecked(full: string, before: BigIntStats) {
  const fd = openSync(full, readFlags)
  try {
    const opened = fstatSync(fd, { bigint: true })
    if (!regular(opened) || !sameVersion(before, opened)) throw changed()
    return fd
  } catch (e) { closeSync(fd); throw e }
}

const stop = new Set(('a all an and any arg args array as assert async at await before bigint bind boolean break buffer call case catch ' +
  'class const constructor continue create data date declare default delete document each else enum error event export exports extends ' +
  'false file files finally for from function get global if implements import in index init instanceof interface into is it join key ' +
  'length let list map match method module name never new next node null number object of on optional or override package path private ' +
  'process project promise protected public push readonly record require resolve result return run script select set source static string ' +
  'super switch symbol table target test tests text that the then this throw to true try type typeof undefined unit unknown update ' +
  'use value var void while window with yield').split(/\s+/u))
const layout = new Set('active app block btn button center col column container disabled flex grid hidden inline item label main open panel row section selected show visible wrap wrapper'.split(' '))
function parts(word: string) {
  if (/^[A-Za-z][a-z0-9]+$/u.test(word)) {
    const token = word.toLowerCase()
    return stop.has(token) ? [] : [token]
  }
  if (/[^\x00-\x7f]/u.test(word)) {
    return word.replace(/([a-z\d])([A-Z])/gu, '$1 $2').replace(/([A-Z])([A-Z][a-z])/gu, '$1 $2')
      .toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(t => t.length >= 2 && !/^\d+$/u.test(t) && !stop.has(t))
  }
  const tokens: string[] = []
  let start = 0, letters = false, prevUpper = false
  for (let i = 0; i <= word.length; i++) {
    const c = word.charCodeAt(i), upper = c >= 65 && c <= 90, lower = c >= 97 && c <= 122
    const separator = !upper && !lower && !(c >= 48 && c <= 57)
    const next = word.charCodeAt(i + 1)
    if (separator || (upper && i > start && (!prevUpper || next >= 97 && next <= 122))) {
      if (letters && i - start >= 2) {
        const token = word.slice(start, i).toLowerCase()
        if (!stop.has(token)) tokens.push(token)
      }
      start = separator ? i + 1 : i
      letters = false
    }
    letters ||= upper || lower
    prevUpper = upper
  }
  return tokens
}
const asciiLetter = (c: number) => (c | 32) >= 97 && (c | 32) <= 122
function addIdentifiers(text: string, declarations: Set<number>, refs: Set<string>) {
  for (let i = 0; i < text.length;) {
    let c = text.charCodeAt(i)
    if (!asciiLetter(c) && c !== 95 && c !== 36) { i++; continue }
    const start = i++
    while (i < text.length) {
      c = text.charCodeAt(i)
      if (!asciiLetter(c) && (c < 48 || c > 57) && c !== 95 && c !== 36) break
      i++
    }
    if (i - start < 2 || i - start > 128 || declarations.has(start)) continue
    const token = text.slice(start, i)
    if (!refs.has(token) && !stop.has(token.toLowerCase())) refs.add(token)
  }
}
const scriptFile = /\.[cm]?[jt]sx?$/iu
function cleaned(value: string, limit = 96) {
  if (hasSecrets(value)) return ''
  return safeText(value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim(), limit).replace(/[\uD800-\uDBFF]$/u, '')
}
function extract(path: string, sha256: string, raw: Buffer, bytes: number, lineCount?: number): FileOutline {
  const truncated = bytes > mebibyte
  let source: string
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(raw, { stream: truncated }) }
  catch { throw binary() }
  if (hasSecrets(source)) throw new HippoError('PROJECTION_PRIVATE', 'Sensitive content; outline unavailable.')
  const starts = [0]
  for (let p = source.indexOf('\n'); p !== -1; p = source.indexOf('\n', p + 1)) starts.push(p + 1)
  lineCount ??= starts.length - Number(!raw.length || raw[raw.length - 1] === 10)
  const lineAt = (p: number) => {
    let lo = 0, hi = starts.length
    while (lo + 1 < hi) { const m = (lo + hi) >>> 1; if (starts[m]! <= p) lo = m; else hi = m }
    return lo + 1
  }
  const entries: OutlineEntry[] = [], defined = new Set<string>(), refs = new Set<string>()
  const runtime = new Set<string>(), types = new Set<string>(), hooks = new Set<string>(), lexical = new Set<string>()
  const entry = (pos: number, kind: OutlineEntry['kind'], symbol: string, signature: string) => {
    const line = lineAt(pos)
    if (entries.length === 24 && entries[23]!.line <= line) return
    const name = cleaned(symbol), text = cleaned(signature)
    if (!name || !text) return
    const where = entries.findIndex(e => e.line > line)
    entries.splice(where < 0 ? entries.length : where, 0, { line, kind, symbol: name, signature: text })
    if (entries.length > 24) entries.pop()
  }
  const stem = posix.basename(path).replace(/(?:\.(?:test|spec))?\.[^.]+$/iu, '')
  for (const t of parts(stem)) lexical.add('stem:' + t)
  function hook(value: string) {
    if (value && !(value.startsWith('.') && layout.has(value.slice(1).toLowerCase()))) hooks.add(value)
  }
  function selectors(value: string) {
    for (const m of value.matchAll(/(?:[.#][a-z_][\w-]*|\b(?:data|hippo)-[\w-]+)/giu)) hook(m[0])
  }
  const ext = posix.extname(path).toLowerCase()
  let identifiers = source
  const declarationNames = new Set<number>()
  if (scriptFile.test(path)) {
    // Mask comments and literals for declaration depth and symbol references. Offsets stay in original coordinates.
    const code = source.replace(/\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/gu,
      match => match.includes('\n') ? match.replace(/[^\n]+/gu, s => ' '.repeat(s.length)) : ' '.repeat(match.length))
    identifiers = code
    const imports = /\b(import|export)\s+(type\s+)?((?:[\w$]+\s*,\s*)?(?:\{[^{}]*\}|\*\s+as\s+[\w$]+)|[\w$]+|\*)\s+from\s*(['"])([^'"\r\n]+)\4/gu
    for (const m of source.matchAll(imports)) {
      if (code[m.index] === ' ') continue
      const clause = m[3]!.trim()
      const typeOnly = !!m[2] || (clause.startsWith('{') && clause.slice(1, -1).split(',').filter(x => x.trim()).every(x => /^\s*type\s+\w/u.test(x)))
      ;(typeOnly ? types : runtime).add(m[5]!)
    }
    for (const m of source.matchAll(/\b(?:import\s*(?:\(\s*)?|require\s*\(\s*)(['"])([^'"\r\n]+)\1/gu)) {
      if (code[m.index] !== ' ') runtime.add(m[2]!)
    }
    let depth = 0, pendingClass = false
    const classScopes = new Set<number>()
    const declarations = /[{}]|\b(function|class|interface|type|enum|const|let|var)\s+\*?\s*([\w$]+)/gu
    const members = /[{}]|\b(function|class|interface|type|enum|const|let|var)\s+\*?\s*([\w$]+)|(?<![\w$])#?[A-Za-z_$][\w$]*(?=\s*(?:\(|<))/gu
    for (let pos = 0; pos < code.length;) {
      // Calls in ordinary function bodies cannot declare class members.
      const pattern = classScopes.has(depth) ? members : declarations
      pattern.lastIndex = pos
      const m = pattern.exec(code)
      if (!m) break
      pos = pattern.lastIndex
      if (m[0] === '{') { depth++; if (pendingClass) classScopes.add(depth); pendingClass = false; continue }
      if (m[0] === '}') { classScopes.delete(depth); depth--; continue }
      const keyword = m[1], name = m[2] ?? m[0]
      let kind: OutlineEntry['kind']
      if (keyword && depth === 0) {
        const suffix = keyword === 'type' || keyword === 'const' || keyword === 'let' || keyword === 'var' ? code.slice(pos, pos + 768) : ''
        if (keyword === 'type' && !/^\s*(?:<[^;={}]*>)?\s*=/u.test(suffix)) continue
        if (['const', 'let', 'var'].includes(keyword)) {
          if (/^\s*(?::[^=;]+)?=\s*(?:async\s*)?(?:<[^;<>]*>\s*)?(?:\([^;=]*?\)|[\w$]+)\s*(?::[^;=]+)?=>/u.test(suffix)) kind = 'function'
          else if (/\bexport\s+(?:declare\s+)?$/u.test(code.slice(Math.max(0, m.index - 32), m.index))) kind = 'export'
          else continue
        } else if (keyword === 'enum') kind = 'type'
        else if (keyword === 'class') { kind = 'class'; pendingClass = true }
        else kind = keyword as 'function' | 'interface' | 'type'
      } else if (!keyword && classScopes.has(depth) &&
        /(?:^|[{};\n])\s*(?:(?:public|private|protected|static|async|override|abstract|get|set)\s+)*\*?$/u.test(code.slice(Math.max(0, m.index - 128), m.index))) kind = 'function'
      else continue
      defined.add(name)
      declarationNames.add(m.index + (m[2] ? m[0].lastIndexOf(name) : 0))
      if (entries.length < 24) {
        const start = m.index, rest = source.slice(start, start + 384)
        const signature = rest.split(kind === 'export' ? /[=;\n]/u : /=>|[;{\n]/u, 1)[0]!
        entry(start, kind, name, signature)
      }
    }
    for (const m of source.matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`\[]?([\w]+)/giu)) {
      const name = 'table:' + m[1]!.toLowerCase()
      defined.add(name); entry(m.index, 'table', name, 'CREATE TABLE ' + m[1]!)
    }
    // These SQL keywords are ASCII even under Unicode case folding. Check their boundaries and table
    // names with the Unicode grammar at candidate keywords, including those inside SQL literals.
    const verb = /\b(?:from|into|update|join)\b/gi
    const tableAt = /\b(?:FROM|INTO|UPDATE|JOIN)\s+["'`\[]?([\w]+)/iuy
    for (let candidate = verb.exec(source); candidate; candidate = verb.exec(source)) {
      tableAt.lastIndex = candidate.index
      const table = tableAt.exec(source)
      if (table) { refs.add('table:' + table[1]!.toLowerCase()); verb.lastIndex = tableAt.lastIndex }
    }
    if (source.includes('getElementById') || source.includes('querySelector')) for (const m of source.matchAll(/\b(getElementById|querySelector(?:All)?)\s*\(\s*(['"`])([^'"`\n]+)\2/gu)) {
      if (code[m.index] === ' ') continue
      if (m[1] === 'getElementById') hook('#' + m[3]); else selectors(m[3]!)
    }
    if (source.includes('classList')) for (const m of source.matchAll(/\bclassList\s*\.\s*(?:add|remove|toggle|contains)\s*\(([^)\n]*)\)/gu)) {
      if (code[m.index] !== ' ') for (const arg of m[1]!.matchAll(/(['"])([\w-]+)\1/gu)) hook('.' + arg[2])
    }
    if (source.includes('data-') || source.includes('hippo-')) for (const m of source.matchAll(/['"`]((?:data|hippo)-[\w-]+)['"`]/gu)) hook(m[1]!)
  } else if (/^\.html?$/u.test(ext)) {
    for (const m of source.matchAll(/\b(src|href|id|class)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))|\b((?:data|hippo)-[\w-]+)/giu)) {
      if (m[5]) { hook(m[5]); continue }
      const value = (m[2] ?? m[3] ?? m[4]!).trim()
      switch (m[1]!.toLowerCase()) {
        case 'id': hook('#' + value); entry(m.index, 'id', value, 'id="' + value + '"'); break
        case 'class': for (const cls of value.split(/\s+/u)) if (cls) hook('.' + cls); break
        default: if (value) runtime.add(value)
      }
    }
  } else if (ext === '.css') {
    for (const m of source.matchAll(/@import\s+(?:url\(\s*)?["']?([^'"\s;)]+)/giu)) runtime.add(m[1]!)
    let depth = 0, start = 0
    for (const m of source.matchAll(/[;{}]/gu)) {
      if (m[0] === '{') {
        const prelude = source.slice(start, m.index), selector = prelude.trim()
        if (selector && !selector.startsWith('@')) {
          selectors(selector)
          if (!depth && entries.length < 8) entry(start + prelude.indexOf(selector), 'selector', selector, selector)
        }
        depth++
      } else if (m[0] === '}') depth--
      start = m.index + 1
    }
  } else if (/^\.(?:md|mdx|markdown)$/u.test(ext)) {
    for (const m of source.matchAll(/^#{1,4}[ \t]+(.+)$/gmu)) entry(m.index, 'heading', m[1]!, m[1]!)
  } else if (ext === '.json') {
    let depth = 0
    for (const m of source.matchAll(/"((?:\\.|[^"\\])*)"\s*:|"(?:\\.|[^"\\])*"|[[\]{}]/gu)) {
      if (m[1] !== undefined && depth === 1 && entries.length < 16) {
        const next = /^\s*(\S)/u.exec(source.slice(m.index + m[0].length, m.index + m[0].length + 128))?.[1]
        const type = next === '{' ? 'object' : next === '[' ? 'array' : next === '"' ? 'string' : next === 't' || next === 'f' ? 'boolean' : next === 'n' ? 'null' : 'number'
        entry(m.index, 'export', m[1], m[1] + ': ' + type)
      } else if (m[0] === '{' || m[0] === '[') depth++
      else if (m[0] === '}' || m[0] === ']') depth--
    }
  } else {
    const nonempty = /^.*\S.*$/gmu
    let first: number | undefined, last: RegExpExecArray | undefined, m: RegExpExecArray | null
    while ((m = nonempty.exec(source))) {
      if (first === undefined) { first = m.index; entry(m.index, 'heading', m[0], m[0]) }
      last = m
    }
    if (last && last.index !== first) entry(last.index, 'heading', last[0], last[0])
  }
  addIdentifiers(identifiers, declarationNames, refs)
  for (const token of [...refs, ...defined]) for (const t of parts(token)) lexical.add(t)
  return { path, sha256, bytes, lineCount, entries, runtimeImports: [...runtime], typeImports: [...types],
    definedSymbols: [...defined], referencedTokens: refs, uiHooks: [...hooks], lexicalTokens: lexical, truncated }
}

function newlines(bytes: Buffer) {
  let count = 0
  for (let i = bytes.indexOf(10); i >= 0; i = bytes.indexOf(10, i + 1)) count++
  return count
}
function readBytes(fd: number, buffer: Buffer) {
  for (let offset = 0; offset < buffer.length;) {
    const n = readSync(fd, buffer, offset, buffer.length - offset, null)
    if (!n) throw changed()
    offset += n
  }
}
function fromBytes(path: string, raw: Buffer, sha = hash('sha256', raw)) {
  const cached = outlines.get(outlineKey(path, sha))
  if (cached) return cached
  if (raw.includes(0)) throw binary()
  return extract(path, sha, raw, raw.length)
}
function verifyFile(full: string, before: BigIntStats) {
  const after = stat(full)
  if (!regular(after) || !sameVersion(before, after)) throw changed()
}
function smallOutline(ctx: ProjectionContext, path: string, full: string, info: BigIntStats, scratch: Buffer) {
  check(ctx)
  assertAllowed(ctx, path)
  const fd = openChecked(full, info), size = Number(info.size)
  try {
    const raw = size <= scratch.length ? scratch.subarray(0, size) : Buffer.allocUnsafe(size)
    readBytes(fd, raw)
    verifyFile(full, info)
    return fromBytes(path, raw)
  } finally { closeSync(fd) }
}
async function largeOutline(ctx: ProjectionContext, path: string, full: string, info: BigIntStats) {
  const size = Number(info.size)
  if (!Number.isSafeInteger(size)) throw new HippoError('PROJECTION_SIZE', 'File is too large for a complete content identity.')
  const fd = openChecked(full, info)
  try {
    const digest = createHash('sha256'), prefix = Buffer.allocUnsafe(mebibyte), chunk = Buffer.allocUnsafe(256 * 1024)
    let lines = 0, last = 0
    for (let at = 0; at < size;) {
      if (at && at % mebibyte === 0) await yieldTurn()
      check(ctx)
      assertAllowed(ctx, path)
      if (!safeFileTarget(ctx.cwd, path)) throw unavailable()
      verifyFile(full, info)
      const amount = Math.min(size - at, chunk.length), data = chunk.subarray(0, amount)
      readBytes(fd, data)
      if (data.includes(0)) throw binary()
      digest.update(data)
      if (at < mebibyte) data.copy(prefix, at)
      lines += newlines(data); last = data[amount - 1]!; at += amount
    }
    verifyFile(full, info)
    const sha = digest.digest('hex')
    return outlines.get(outlineKey(path, sha)) ?? extract(path, sha, prefix, size, lines + Number(last !== 10))
  } finally { closeSync(fd) }
}

/** Inspect a regular file, hashing all bytes, including the unparsed tail of large text.
 * @param ctx Live workspace read permissions and cancellation.
 * @param path Project-relative text file.
 * @returns The content-addressed outline, shared for identical file versions.
 */
export async function outlineFile(ctx: ProjectionContext, path: string): Promise<FileOutline> {
  check(ctx)
  const relativeName = checkedName(path)
  assertAllowed(ctx, relativeName)
  await yieldTurn()
  check(ctx)
  checkDirectory(ctx.cwd)
  const name = diskName(ctx, relativeName)
  if (localPath(ctx.cwd, name) !== name || !safeFileTarget(ctx.cwd, name)) throw unavailable()
  const full = join(ctx.cwd, name), info = stat(full)
  if (!regular(info)) throw unavailable()
  const outline = info.size > BigInt(mebibyte) ? await largeOutline(ctx, name, full, info) :
    smallOutline(ctx, name, full, info, Buffer.alloc(0))
  check(ctx); assertAllowed(ctx, name)
  if (!safeFileTarget(ctx.cwd, name)) throw unavailable()
  verifyFile(full, info)
  retain(outlines, outlineKey(name, outline.sha256), outline, 1024)
  return outline
}
const symbolLine = (entry: OutlineEntry) => ('- L' + entry.line + ' [' + entry.kind + '] ' + entry.signature).slice(0, 96).replace(/[\uD800-\uDBFF]$/u, '')
/** Render the first structural declarations within the model's byte budget.
 * @param outline An authorized file outline.
 * @param maxSymbols Maximum displayed symbols, from 1 to 24.
 * @returns At most 1,800 UTF-8 bytes.
 */
export function renderOutline(outline: FileOutline, maxSymbols = 16): string {
  const head = '# Outline: ' + cleaned(outline.path, 240) + ' (' + outline.lineCount + 'L · sha256:' + outline.sha256.slice(0, 8) + ')' + (outline.truncated ? ' [truncated]' : '')
  const note = '[Note: L1 structural outline only; use `read` before editing.]'
  const lines = [head], count = Math.max(1, Math.min(24, Number.isFinite(maxSymbols) ? Math.floor(maxSymbols) : 16))
  let bytes = Buffer.byteLength(head + '\n' + note)
  for (const entry of outline.entries.slice(0, count)) {
    const line = symbolLine(entry), cost = Buffer.byteLength(line) + 1
    if (hasSecrets(line)) continue
    if (bytes + cost > 1800) break
    lines.push(line); bytes += cost
  }
  return [...lines, note].join('\n')
}

type Bucket = 'source' | 'unit_test' | 'acceptance' | 'docs'
function bucket(path: string): Bucket {
  if (/(?:^|\/)(?:execution-acceptance|e2e|acceptance|fixtures?)\/|_acceptance\.[cm]?[jt]sx?$/iu.test(path)) return 'acceptance'
  if (/\.(?:md|mdx|txt|rst)$/iu.test(path)) return 'docs'
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)tests?\//iu.test(path)) return 'unit_test'
  return 'source'
}
interface Edge { imports: number; typeImports: number; symbols: number; tests: number; uiHooks: number }
interface StaticGraph {
  edges: Map<string, Map<string, Edge>>
  degrees: Map<string, number>
  terms: Map<string, Set<string>>
  lengths: Map<string, number>
  buckets: Map<string, Bucket>
  averageLength: number
}
const suffixes = ['.ts', '.tsx', '.mts', '.cts', '.mjs', '.js', '.jsx', '.cjs', '.css', '.html', '.json']
function resolveImport(from: string, target: string, files: ReadonlyMap<string, FileOutline>) {
  const web = /\.(?:css|html?)$/iu.test(from)
  if (!web && !target.startsWith('./') && !target.startsWith('../')) return
  if (/^(?:[a-z][\w+.-]*:|\/\/|#)/iu.test(target)) return
  const specifier = target.split(/[?#]/u, 1)[0]
  if (!specifier) return
  const name = posix.normalize(specifier.startsWith('/') ? specifier.slice(1) : posix.join(posix.dirname(from), specifier))
  if (files.has(name)) return name
  const ext = posix.extname(name), base = name.slice(0, name.length - ext.length)
  // NodeNext projects often import the emitted suffix while the workspace holds TypeScript sources.
  if (ext) {
    const variants: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'], '.jsx': ['.tsx'] }
    for (const suffix of variants[ext] ?? []) if (files.has(base + suffix)) return base + suffix
    return
  }
  for (const suffix of suffixes) if (files.has(name + suffix)) return name + suffix
  for (const suffix of suffixes) if (files.has(name + '/index' + suffix)) return name + '/index' + suffix
}
function post(index: Map<string, Set<string>>, token: string, path: string) {
  const existing = index.get(token)
  if (existing) existing.add(path)
  else index.set(token, new Set([path]))
}

/** Build static adjacency and lexical postings from the complete authorized file set.
 * @param files Authorized content-addressed outlines keyed by normalized path.
 * @returns Raw directional edge strengths, degree and BM25 statistics.
 */
export function buildStaticGraph(files: ReadonlyMap<string, FileOutline>): StaticGraph {
  const graph: StaticGraph = { edges: new Map(), degrees: new Map(), terms: new Map(), lengths: new Map(), buckets: new Map(), averageLength: 1 }
  const definitions = new Map<string, Set<string>>(), hooks = new Map<string, Set<string>>()
  let length = 0
  for (const [path, file] of files) {
    graph.edges.set(path, new Map())
    graph.buckets.set(path, bucket(path))
    for (const symbol of file.definedSymbols) if (!stop.has(symbol.toLowerCase())) post(definitions, symbol, path)
    for (const hook of file.uiHooks) post(hooks, hook, path)
    for (const term of file.lexicalTokens) post(graph.terms, term.replace(/^stem:/u, ''), path)
    graph.lengths.set(path, file.lexicalTokens.size)
    length += file.lexicalTokens.size
  }
  graph.averageLength = length / Math.max(1, files.size) || 1
  function edge(from: string, to: string) {
    const adjacent = graph.edges.get(from)!
    let value = adjacent.get(to)
    if (!value) { value = { imports: 0, typeImports: 0, symbols: 0, tests: 0, uiHooks: 0 }; adjacent.set(to, value) }
    return value
  }
  function testPair(a: string, b: string) {
    const left = graph.buckets.get(a), right = graph.buckets.get(b)
    return left === 'unit_test' && right === 'source' || left === 'source' && right === 'unit_test'
  }
  for (const [path, file] of files) {
    for (const [specifiers, typeOnly] of [[file.runtimeImports, false], [file.typeImports, true]] as const) {
      for (const specifier of specifiers) {
        const target = resolveImport(path, specifier, files)
        if (!target || target === path) continue
        const forward = edge(path, target), back = edge(target, path)
        if (typeOnly) { forward.typeImports++; back.typeImports++ }
        else {
          forward.imports += 1; back.imports += 0.9
          if (testPair(path, target)) { forward.tests++; back.tests++ }
        }
      }
    }
  }
  for (const [path, file] of files) {
    for (const token of file.referencedTokens) {
      const owners = definitions.get(token)
      if (!owners || owners.size > 4) continue
      for (const target of owners) {
        if (target === path) continue
        const adjacent = graph.edges.get(path)!.get(target)
        if (adjacent?.typeImports && !adjacent.imports) continue
        const a = edge(path, target), b = edge(target, path), weight = 1 / owners.size
        a.symbols += weight; b.symbols += weight
        if (testPair(path, target)) { a.tests += weight; b.tests += weight }
      }
    }
  }
  for (const group of hooks.values()) {
    if (group.size < 2 || group.size > 5) continue
    const weight = 0.85 / (group.size - 1)
    for (const a of group) for (const b of group) if (a !== b) {
      const e = edge(a, b); e.symbols += weight; e.uiHooks += weight
    }
  }
  for (const [path, adjacent] of graph.edges) {
    let degree = 0
    for (const e of adjacent.values()) if (e.imports || e.symbols || e.tests) degree++
    graph.degrees.set(path, degree)
  }
  return graph
}

interface HistoryCommit { time: number; files: string[] }
/** Parse name-only history, preserving the original commit size before authorization filtering.
 * @param log Output of git log with the __COMMIT__ timestamp format.
 * @returns Only commits containing two through twelve distinct paths.
 */
export function parseCoChanges(log: string): HistoryCommit[] {
  const commits: HistoryCommit[] = []
  let time = 0, names = new Set<string>()
  function finish() {
    if (time && names.size >= 2 && names.size <= 12) commits.push({ time, files: [...names] })
  }
  for (const line of log.split(/\r?\n/u)) {
    const header = /^__COMMIT__ (\d+)$/u.exec(line)
    if (header) { finish(); time = Number(header[1]); names = new Set() }
    else if (line && names.size <= 12) names.add(line)
  }
  finish()
  return commits
}
/** Calculate one directional contribution of a commit to a file pair.
 * @param epochSeconds Commit timestamp.
 * @param fileCount Original number of distinct changed files.
 * @param nowSeconds Evaluation time.
 * @returns Exponentially decayed historical strength.
 */
export function coChangeWeight(epochSeconds: number, fileCount: number, nowSeconds: number): number {
  if (fileCount < 2 || fileCount > 12) return 0
  return Math.exp(-0.03 * Math.max(0, nowSeconds - epochSeconds) / 86400) / (fileCount - 1)
}
function gitControl(git: string, name: string, limit: number) {
  if (!safeFileTarget(git, name)) return
  const full = join(git, name), info = stat(full)
  if (!regular(info) || info.size > limit) return
  const fd = openChecked(full, info)
  try {
    const data = Buffer.allocUnsafe(Number(info.size))
    readBytes(fd, data); verifyFile(full, info)
    return data.toString('utf8').trim()
  } finally { closeSync(fd) }
}
function gitHead(cwd: string) {
  try {
    // An external worktree gitdir, object alternate, or symbolic metadata target is outside this workspace.
    const git = join(cwd, '.git')
    if (!stat(git)?.isDirectory() || !safeFileTarget(cwd, '.git/objects/info/alternates') ||
      stat(join(git, 'objects/info/alternates')) || stat(join(git, 'objects/info/http-alternates')) || stat(join(git, 'commondir'))) return
    const raw = gitControl(git, 'HEAD', 1024)
    if (!raw) return
    const oid = /^(?:[a-f\d]{40}|[a-f\d]{64})$/u
    if (oid.test(raw)) return raw
    const ref = /^ref: (refs\/[\w./-]+)$/u.exec(raw)?.[1]
    if (!ref || ref.split('/').some(p => !p || p === '.' || p === '..')) return
    const direct = gitControl(git, ref, 128)
    if (direct && oid.test(direct)) return direct
    const packed = gitControl(git, 'packed-refs', 2 * mebibyte)
    for (const row of packed?.split('\n') ?? []) {
      const [id, name] = row.trim().split(' ')
      if (name === ref && id && oid.test(id)) return id
    }
  } catch { /* Missing or inaccessible Git metadata leaves static navigation available. */ }
}
const localGitKeys: Record<string, string[]> = {
  core: ['repositoryformatversion', 'filemode', 'bare', 'logallrefupdates', 'symlinks', 'ignorecase', 'autocrlf', 'safecrlf', 'precomposeunicode', 'longpaths'],
  user: ['name', 'email', 'signingkey', 'useconfigonly'], remote: ['url', 'pushurl', 'fetch', 'tagopt', 'prune'],
  branch: ['remote', 'merge', 'pushremote', 'rebase', 'description'], init: ['defaultbranch'], extensions: ['objectformat'],
  pull: ['rebase', 'ff'], push: ['default', 'autosetupremote'], fetch: ['prune', 'prunetags']
}
function localGitConfig(config: string) {
  let section = ''
  for (const raw of config.split(/\r?\n/u)) {
    const line = raw.trim()
    if (!line || /^[#;]/u.test(line)) continue
    if (line.endsWith('\\')) return false
    if (line.startsWith('[')) {
      const head = /^\[([a-z]+)(?:\s+"[^"\\]*")?\]\s*(?:[#;].*)?$/iu.exec(line)
      section = head?.[1]?.toLowerCase() ?? ''
      if (!Object.hasOwn(localGitKeys, section)) return false
    } else {
      const option = /^([\w-]+)(?:\s*=|\s*$)/u.exec(line)?.[1]?.toLowerCase()
      if (!option || !localGitKeys[section]?.includes(option)) return false
    }
  }
  return true
}
function safeHistoryMetadata(ctx: ProjectionContext, deadline: number) {
  const git = join(ctx.cwd, '.git'), folders = [git]
  let visited = 0
  try {
    // Git resolves loose objects, packs, refs and auxiliary metadata itself. Reject redirects before starting it.
    while (folders.length) {
      check(ctx)
      const folder = folders.pop()!
      checkDirectory(folder)
      const dir = opendirSync(folder)
      try {
        for (let ent = dir.readSync(); ent; ent = dir.readSync()) {
          if (++visited > 4096 || performance.now() >= deadline || ent.isSymbolicLink()) return false
          const full = join(folder, ent.name), info = stat(full)
          if (info?.isDirectory()) folders.push(full)
          else if (!regular(info)) return false
        }
      } finally { dir.closeSync() }
    }
    for (const name of ['config', 'config.worktree']) {
      if (!stat(join(git, name))) continue
      const config = gitControl(git, name, 128 * 1024)
      if (config === undefined || !localGitConfig(config)) return false
    }
    return !stat(join(git, 'objects/info/alternates')) && !stat(join(git, 'objects/info/http-alternates')) && !stat(join(git, 'commondir'))
  } catch (e) { check(ctx); if (ignorable(e)) return false; throw e }
}
async function history(ctx: ProjectionContext) {
  const oid = gitHead(ctx.cwd)
  if (!oid) return
  const key = resolve(ctx.cwd) + '\0' + oid, cached = histories.get(key)
  if (cached) return { key, commits: cached }
  const deadline = performance.now() + 1500
  if (!safeHistoryMetadata(ctx, deadline)) return
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (/^git_/iu.test(k)) delete env[k]
  const nullFile = process.platform === 'win32' ? 'NUL' : '/dev/null'
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullFile,
    GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' })
  const args = ['--no-pager', '--no-replace-objects', '--git-dir=.git', '--work-tree=.', '-c', 'core.quotePath=false',
    '-c', 'core.attributesFile=' + nullFile, '-c', 'core.excludesFile=' + nullFile, '-c', 'core.hooksPath=' + nullFile,
    '-c', 'core.commitGraph=false', '-c', 'core.multiPackIndex=false', '-c', 'protocol.allow=never', 'log', oid, '-n', '120', '--format=__COMMIT__ %ct', '--name-only',
    '--no-ext-diff', '--no-textconv', '--no-renames', '--no-show-signature', '--']
  const log = await new Promise<string | undefined>(done => {
    execFile('git', args, { cwd: ctx.cwd, encoding: 'utf8', signal: ctx.signal, timeout: 1500, killSignal: 'SIGKILL',
      windowsHide: true, maxBuffer: 2 * mebibyte, env }, (error, stdout) => done(error ? undefined : stdout))
  })
  check(ctx)
  if (log !== undefined && gitHead(ctx.cwd) === oid) return { key, commits: parseCoChanges(log) }
}
function historyEdges(commits: HistoryCommit[], files: ReadonlyMap<string, FileOutline>) {
  const adjacent = new Map<string, Map<string, number>>(), nowSeconds = Date.now() / 1000
  for (const { time, files: changedFiles } of commits) {
    const weight = coChangeWeight(time, changedFiles.length, nowSeconds)
    if (!weight) continue
    const visible = changedFiles.filter(x => files.has(x))
    for (const a of visible) {
      let neighbors = adjacent.get(a)
      if (!neighbors) { neighbors = new Map(); adjacent.set(a, neighbors) }
      for (const b of visible) if (a !== b) neighbors.set(b, Math.min(1.5, (neighbors.get(b) ?? 0) + weight))
    }
  }
  return adjacent
}

interface Score { path: string; score: number; labels: Set<string> }
function rank(files: ReadonlyMap<string, FileOutline>, graph: StaticGraph, commits: HistoryCommit[], seeds: string[], query: string[]) {
  const weak = historyEdges(commits, files), scores = new Map<string, Score>(), seedSet = new Set(seeds)
  const compare = (a: Score, b: Score) => b.score - a.score || byName(a.path, b.path)
  function add(path: string, amount: number, labels: string[]) {
    if (!amount || seedSet.has(path)) return
    let row = scores.get(path)
    if (!row) { row = { path, score: 0, labels: new Set() }; scores.set(path, row) }
    row.score += amount
    for (const label of labels) row.labels.add(label)
  }
  function expand(from: string, first?: number) {
    const edges = graph.edges.get(from)!, co = weak.get(from)
    function visit(to: string, edge?: Edge) {
      if (seedSet.has(to)) return
      const history = co?.get(to) ?? 0
      const labels: string[] = []
      let weight = history
      if (edge) {
        if (edge.imports) { weight += 1.6 * Math.min(3, edge.imports); labels.push('imports') }
        if (edge.typeImports) { weight += 0.15 * Math.min(1, edge.typeImports); labels.push('typeImports') }
        if (edge.symbols) { weight += 1.4 * Math.min(3, edge.symbols); if (edge.symbols > edge.uiHooks) labels.push('symbols') }
        if (edge.uiHooks) labels.push('uiHooks')
        if (edge.tests) { weight += 2 * Math.min(3, edge.tests); labels.push('tests') }
      }
      if (history) labels.push('co-changed(weak)')
      const degree = graph.degrees.get(to) ?? 0
      weight = weight / Math.log2(2 + degree) * (degree > 25 ? 0.45 : 1)
      if (first !== undefined) {
        weight *= first * (edge?.tests ? 1.20 : 0.55)
        if (weight < 0.08) return
        labels.push('hop2')
      }
      add(to, weight, labels)
    }
    for (const [to, edge] of edges) visit(to, edge)
    if (co) for (const to of co.keys()) if (!edges.has(to)) visit(to)
  }
  for (const seed of seeds) expand(seed)
  const first = [...scores.values()].sort(compare).slice(0, 12)
    .filter(x => graph.buckets.get(x.path) === 'source' && graph.degrees.get(x.path)! <= 25).map(x => [x.path, x.score] as const)
  for (const [from, score] of first) expand(from, score)
  const terms = new Set(query.flatMap(parts))
  for (const seed of seeds) for (const token of files.get(seed)!.lexicalTokens) {
    if (token.startsWith('stem:')) terms.add(token.slice(5))
    else {
      const df = graph.terms.get(token)?.size ?? 0
      if (df >= 2 && df <= 12) terms.add(token)
    }
  }
  const lexical = new Map<string, number>()
  for (const term of terms) {
    const owners = graph.terms.get(term)
    if (!owners) continue
    const idf = Math.log1p((files.size - owners.size + 0.5) / (owners.size + 0.5))
    for (const path of owners) {
      const tokens = files.get(path)!.lexicalTokens
      const fields = (tokens.has('stem:' + term) ? 1.7 : 0) + (tokens.has(term) ? 0.5 : 0)
      const norm = 2.2 / (1 + 1.2 * (0.25 + 0.75 * graph.lengths.get(path)! / graph.averageLength))
      lexical.set(path, (lexical.get(path) ?? 0) + idf * fields * norm)
    }
  }
  for (const [path, score] of lexical) if (score >= 3) add(path, Math.min(1.6, score / 3), ['BM25'])
  return [...scores.values()].sort(compare)
}
function mapSymbol(entry: OutlineEntry, deniedNames: Set<string>) {
  // Seed summaries may contain literal imports, comments, JSON keys, or headings naming a private neighbor.
  // Only path-free declaration text is eligible; the outline's raw import targets never enter a map.
  let text = entry.signature
  if (/[./\\'"`]/u.test(text)) text = /^[#$\w:-]+$/u.test(entry.symbol) ? entry.symbol : ''
  if (!text || hasSecrets(text) || [...deniedNames].some(name => text.toLowerCase().includes(name))) return ''
  return symbolLine({ ...entry, signature: text })
}
function renderMap(files: ReadonlyMap<string, FileOutline>, graph: StaticGraph, ranked: Score[], seeds: string[], args: HippoProjectMapArgs,
  partial: boolean, deniedNames: Set<string>): ProjectMapResult {
  const source: Score[] = [], tests: Score[] = [], acceptance: Score[] = []
  const hasScript = ranked.some(row => graph.buckets.get(row.path) === 'source' && scriptFile.test(row.path))
  let templates = 0
  for (const row of ranked) {
    switch (graph.buckets.get(row.path)) {
      case 'source':
        if (source.length >= 12) break
        if (/\.(?:css|html?)$/iu.test(row.path) && ++templates > 3 && hasScript) break
        source.push(row); break
      case 'unit_test': if (args.include_tests !== false && tests.length < 4) tests.push(row); break
      default: if (args.include_acceptance && acceptance.length < 4) acceptance.push(row)
    }
  }
  const tierA = source.slice(0, 6), tierB = source.slice(6)
  const summaries = seeds.map(path => files.get(path)!.entries.map(e => mapSymbol(e, deniedNames)).filter(Boolean).slice(0, 4))
  let labels = true
  function section(title: string, rows: Score[]) {
    return rows.length ? [title, ...rows.map(r => '- ' + r.path + (labels ? ' [' + [...r.labels].join(', ') + ']' : ''))] : []
  }
  const render = () => ['# Seeds (L1)', ...seeds.flatMap((path, i) => [path, ...summaries[i]!]),
    ...section('# Tier A — related source', tierA), ...section('# Tier B — verify via read/grep before editing', tierB),
    ...section('# Related Unit Tests', tests), ...section('# Acceptance / Docs', acceptance), ...(partial ? ['[partial index]'] : [])].join('\n')
  let text = render()
  while (Buffer.byteLength(text) > 3400) {
    if (tierB.length) tierB.pop()
    else if (tests.length) tests.pop()
    else {
      const remaining = summaries.findLast(lines => lines.length > 0)
      if (remaining) remaining.pop()
      else if (acceptance.length) acceptance.pop()
      else if (labels) labels = false
      else if (tierA.length) tierA.pop()
      else throw unavailable()
    }
    text = render()
  }
  return { text, seeds, tierA: [...seeds, ...tierA.map(r => r.path)], tierB: tierB.map(r => r.path),
    unitTests: tests.map(r => r.path), bytes: Buffer.byteLength(text) }
}

function ignorable(e: unknown) {
  return e instanceof Error && 'code' in e && typeof e.code === 'string' &&
    ['EACCES', 'ENOENT', 'ENOTDIR', 'EPERM', 'ELOOP', 'PROJECTION_FILE', 'PROJECTION_PRIVATE', 'PROJECTION_BINARY'].includes(e.code)
}
interface TreeEntry { name: string; directory: boolean; file: boolean }
function* projectFiles(ctx: ProjectionContext, seeds: string[], denied: (path: string) => void, knownNames: Map<string, Bucket>[],
  pinnedEntries: (path: string) => TreeEntry[] | undefined, prefix = ''): Generator<string> {
  const dir = join(ctx.cwd, prefix)
  check(ctx)
  if (prefix && !ctx.allowed(prefix)) { denied(prefix); return }
  let entries = pinnedEntries(prefix)
  try {
    if (!entries) {
      if (prefix && !safeFileTarget(ctx.cwd, prefix)) return
      checkDirectory(dir)
      entries = readdirSync(dir, { withFileTypes: true }).filter(e => !e.isSymbolicLink()).map(e => ({ name: e.name, directory: e.isDirectory(), file: e.isFile() }))
    }
  }
  catch (e) { if (ignorable(e)) return; throw e }
  const folders = seeds.map(p => posix.dirname(p)).map(p => p === '.' ? '' : p)
  const priority = (part: string, directory: boolean) => {
    if (directory && folders.some(parent => parent === part || parent.startsWith(part + '/'))) return 0
    if (!directory && folders.includes(prefix)) return 1
    return 2
  }
  const ordered = entries.map(ent => {
    const path = prefix ? prefix + '/' + ent.name : ent.name
    return { ent, path, priority: priority(path, ent.directory) }
  }).sort((a, b) => a.priority - b.priority || byName(a.path, b.path))
  for (const { ent, path } of ordered) {
    // A previously indexed spelling already passed the immutable lexical filters. File type, bytes and trust are checked afresh.
    if (!knownNames.some(names => names.has(path)) && (!projectName(path) || /[\p{Zl}\p{Zp}]/u.test(path) || hasSecrets(path))) continue
    if (ent.directory) yield* projectFiles(ctx, seeds, denied, knownNames, pinnedEntries, path)
    else if (ent.file && (usualTextName(path) || /\.mdx$/iu.test(path))) yield path
  }
}
function graphKey(files: ReadonlyMap<string, FileOutline>) {
  return hash('sha256', [...files.keys()].sort(byName).map(path => path + ':' + files.get(path)!.sha256).join('\n'))
}
interface CandidatePath { path: string; full: string; parent: string; seed: boolean }
interface Candidate extends CandidatePath { info: BigIntStats }
type Exclusion = 'PROJECTION_PRIVATE' | 'PROJECTION_BINARY'
type ExcludedFiles = Map<string, { sha: string; code: Exclusion }>
const classified = new Map<string, Exclusion>()
const nativeFileLimit = 320
const nativeGroupSize = 32
const warmRoots = new Map<string, number>()
interface PreviousScan {
  paths: CandidatePath[]
  byPath: Map<string, CandidatePath>
  digests: Map<string, string>
  graph: string
  answer?: { request: string; result: ProjectMapResult }
}
const previousScans = new Map<string, PreviousScan>()
function copyMap(result: ProjectMapResult): ProjectMapResult {
  return { ...result, seeds: [...result.seeds], tierA: [...result.tierA], tierB: [...result.tierB], unitTests: [...result.unitTests] }
}
function mapBytes(path: string, raw: Buffer, excluded: ExcludedFiles) {
  const sha = hash('sha256', raw), previous = classified.get(sha)
  if (previous) {
    excluded.set(path, { sha, code: previous })
    throw previous === 'PROJECTION_BINARY' ? binary() : new HippoError(previous, 'Sensitive content; outline unavailable.')
  }
  try { return fromBytes(path, raw, sha) }
  catch (e) {
    if (e instanceof HippoError && (e.code === 'PROJECTION_BINARY' || e.code === 'PROJECTION_PRIVATE')) excluded.set(path, { sha, code: e.code })
    throw e
  }
}
function loadKernel() {
  const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi')
  const lib = koffi.load('kernel32.dll'), nt = koffi.load('ntdll.dll')
  return {
    address: koffi.address,
    open: lib.func('__stdcall', 'CreateFileW', 'intptr', ['str16', 'uint', 'uint', 'void*', 'uint', 'uint', 'intptr']),
    relative: nt.func('__stdcall', 'NtOpenFile', 'int32', ['void*', 'uint32', 'void*', 'void*', 'uint32', 'uint32']),
    entries: nt.func('__stdcall', 'NtQueryDirectoryFile', 'int32', ['intptr', 'intptr', 'void*', 'void*', 'void*', 'void*', 'uint32', 'uint32', 'uint8', 'void*', 'uint8']),
    close: nt.func('__stdcall', 'NtClose', 'int32', ['intptr']),
    status: nt.func('__stdcall', 'NtQueryInformationFile', 'int32', ['intptr', 'void*', 'void*', 'uint32', 'uint32']),
    physical: lib.func('__stdcall', 'GetFinalPathNameByHandleW', 'uint', ['intptr', 'void*', 'uint', 'uint']),
    read: nt.func('__stdcall', 'NtReadFile', 'int32', ['intptr', 'intptr', 'void*', 'void*', 'void*', 'void*', 'uint32', 'void*', 'void*'])
  }
}
type Kernel = ReturnType<typeof loadKernel>
let kernel: Kernel | null | undefined
function nativeBatch(ctx: ProjectionContext) {
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch) || !/^[a-z]:[/\\]/iu.test(ctx.cwd)) return
  if (kernel === undefined) {
    try { kernel = loadKernel() } catch { kernel = null /* The portable checked reader works without native bindings. */ }
  }
  if (!kernel || (warmRoots.get(ctx.cwd) ?? 0) > nativeFileLimit) return
  const api = kernel, root = api.open(toNamespacedPath(ctx.cwd), 0x81, 3, null, 3, 0x02200000, 0)
  if (root === -1) return
  const info = Buffer.alloc(72), io = Buffer.alloc(16), physical = Buffer.alloc(4096)
  // FILE_STAT_INFORMATION returns attributes, end of file and link count in one query on this exact handle.
  const status = (h: number) => api.status(h, io, info, info.length, 68) === 0 && io.readUInt32LE(8) === info.length
  const expectedRoot = toNamespacedPath(ctx.cwd).toLowerCase()
  function rootMatches() {
    const length = api.physical(root, physical, physical.length / 2, 0)
    return length > 0 && length * 2 < physical.length && physical.toString('utf16le', 0, length * 2).toLowerCase() === expectedRoot
  }
  if (!rootMatches() || !status(root) || (info.readUInt32LE(56) & 0x410) !== 0x10) { api.close(root); return }
  const dirs = new Map<string, number>([['', root]])
  const handles = new Set<number>(), checked = new Set<number>()
  // 64-bit Windows OBJECT_ATTRIBUTES and UNICODE_STRING. The kernel resolves only one portable name against the
  // already-open parent directory. FILE_OPEN_REPARSE_POINT applies to every component, including the file itself.
  const attrs = Buffer.alloc(48), unicode = Buffer.alloc(16), handle = Buffer.alloc(8)
  const leaf = Buffer.alloc(512), scratch = Buffer.allocUnsafe(64 * 1024)
  const listing = Buffer.allocUnsafe(64 * 1024)
  attrs.writeUInt32LE(48); attrs.writeBigUInt64LE(api.address(unicode), 16); attrs.writeUInt32LE(0x40, 24)
  unicode.writeBigUInt64LE(api.address(leaf), 8)
  function openDirectory(parent: number, name: string) {
    const n = leaf.write(name, 0, 'utf16le')
    if (!n || n !== 2 * name.length) return
    unicode.writeUInt16LE(n); unicode.writeUInt16LE(n, 2); attrs.writeBigUInt64LE(BigInt(parent), 8)
    // Directory handles share writes but prevent renames. The kernel opens the child itself, including reparse points.
    const status = api.relative(handle, 0x00100081, attrs, io, 3, 0x00200021)
    return status === 0 ? Number(handle.readBigUInt64LE()) : undefined
  }
  function directory(path: string): number | undefined {
    const existing = dirs.get(path)
    if (existing !== undefined) return existing
    if (dirs.size >= 128) return
    const slash = path.lastIndexOf('/'), parent = directory(slash < 0 ? '' : path.slice(0, slash))
    if (parent === undefined) return
    const h = openDirectory(parent, path.slice(slash + 1))
    if (h === undefined) return
    if (!status(h) || (info.readUInt32LE(56) & 0x410) !== 0x10) { api.close(h); return }
    dirs.set(path, h); return h
  }
  // An asynchronous open needs stable native pointers until its callback. Two alternating groups overlap opening
  // the next paths with checking and hashing the current files. All memory and handles belong to this invocation.
  const groups = [[], []] as { record: Buffer; handle: Buffer; io: Buffer }[][]
  function slot(lane: number, index: number) {
    let s = groups[lane]![index]
    if (!s) {
      const record = Buffer.alloc(600), base = api.address(record)
      record.writeUInt32LE(48); record.writeBigUInt64LE(base + 48n, 16); record.writeUInt32LE(0x40, 24)
      record.writeBigUInt64LE(base + 88n, 56)
      s = { record, handle: record.subarray(64, 72), io: record.subarray(72, 88) }; groups[lane]![index] = s
    }
    return s
  }
  return {
    directory,
    own(h: number) { handles.add(h) },
    discard(h: number) { handles.delete(h); checked.delete(h); api.close(h) },
    owns(h: number) { return handles.has(h) },
    takeVerification(h: number) { return checked.delete(h) },
    entries(path: string): TreeEntry[] | undefined {
      const h = directory(path)
      if (h === undefined) return
      const out: TreeEntry[] = []
      let restart = 1
      for (;;) {
        // FILE_DIRECTORY_INFORMATION, enumerated through the same no-reparse directory handle used for opening children.
        const rc = api.entries(h, 0, null, null, io, listing, listing.length, 1, 0, null, restart)
        if (rc === -2147483642) return out // STATUS_NO_MORE_FILES
        const size = io.readUInt32LE(8)
        if (rc !== 0 || size < 64 || size > listing.length) return
        restart = 0
        for (let at = 0; at + 64 <= size;) {
          const next = listing.readUInt32LE(at), attrs = listing.readUInt32LE(at + 56), length = listing.readUInt32LE(at + 60)
          if (!length || length % 2 || at + 64 + length > size) return
          const name = listing.toString('utf16le', at + 64, at + 64 + length)
          if (name !== '.' && name !== '..' && !(attrs & 0x440)) out.push({ name, directory: !!(attrs & 0x10), file: !(attrs & 0x10) })
          if (!next) break
          if (next < 64 + length || at + next + 64 > size) return
          at += next
        }
      }
    },
    open(paths: CandidatePath[], lane: number) {
      let index = 0
      return batchIO<CandidatePath, number | undefined>(paths, (path, done) => {
        const parent = directory(path.parent), name = posix.basename(path.path)
        if (parent === undefined || !name || name.length > 255) { done(null); return }
        const s = slot(lane, index++), n = s.record.write(name, 88, 'utf16le')
        s.record.writeUInt16LE(n, 48); s.record.writeUInt16LE(n, 50); s.record.writeBigUInt64LE(BigInt(parent), 8)
        // Only share reads. Existing writers and writable mappings instead take the portable full-byte path.
        api.relative.async(s.handle, 0x00100081, s.record, s.io, 1, 0x00200060, (error: Error | null, rc: number) => {
          if (error || rc !== 0) { done(null); return }
          const h = Number(s.handle.readBigUInt64LE()); handles.add(h); done(null, h)
        })
      })
    },
    file(path: CandidatePath, h: number, excluded: ExcludedFiles): FileOutline | 'excluded' | 'skipped' | undefined {
      let keep = false
      try {
        if (!status(h) || info.readUInt32LE(56) & 0x410 || info.readUInt32LE(64) !== 1) return
        const size = info.readUInt32LE(48)
        if (info.readUInt32LE(52) || size > mebibyte) {
          if (path.seed) throw largeSeed()
          return 'skipped'
        }
        const raw = size <= scratch.length ? scratch.subarray(0, size) : Buffer.allocUnsafe(size)
        // A full-byte hash is necessary even on NTFS: dirty memory-mapped pages may change without advancing USN.
        if (size && (api.read(h, 0, null, null, io, raw, size, null, null) !== 0 || io.readUInt32LE(8) !== size)) throw changed()
        checked.add(h); keep = true
        try { return mapBytes(path.path, raw, excluded) }
        catch (e) { if (!path.seed && e instanceof HippoError && (e.code === 'PROJECTION_BINARY' || e.code === 'PROJECTION_PRIVATE')) return 'excluded'; throw e }
      } finally { if (!keep) { handles.delete(h); api.close(h) } }
    },
    verify() {
      if (!rootMatches()) throw changed()
      for (const h of dirs.values()) if (!status(h) || (info.readUInt32LE(56) & 0x410) !== 0x10) throw changed()
      // Windows permits adding a hardlink even when the held handle denies write and delete sharing.
      for (const h of checked) if (!status(h) || info.readUInt32LE(56) & 0x410 || info.readUInt32LE(64) !== 1) throw changed()
    },
    close() {
      for (const h of handles) api.close(h)
      for (const h of dirs.values()) api.close(h)
      handles.clear(); checked.clear(); dirs.clear()
    }
  }
}
type Completion<T> = (error: unknown, value?: T) => void
/** One completion barrier per bounded native I/O batch, including failed entries and their cleanup. */
function batchIO<I, T>(items: I[], submit: (item: I, done: Completion<T>) => void): Promise<PromiseSettledResult<T>[]> {
  return new Promise(resolve => {
    if (!items.length) { resolve([]); return }
    const results: PromiseSettledResult<T>[] = new Array(items.length)
    let remaining = items.length
    items.forEach((item, i) => {
      const done: Completion<T> = (error, value) => {
        results[i] = error ? { status: 'rejected', reason: error } : { status: 'fulfilled', value: value! }
        if (!--remaining) resolve(results)
      }
      try { submit(item, done) } catch (e) { done(e) }
    })
  })
}
function fileStatus(file: CandidatePath, done: Completion<BigIntStats | undefined>) {
  lstat(file.full, { bigint: true }, (e, info) => { if (e && !ignorable(e)) done(e); else done(null, e ? undefined : info) })
}
function readOpened(ctx: ProjectionContext, file: Candidate, fd: number, scratch: Buffer, excluded: ExcludedFiles) {
  check(ctx); assertAllowed(ctx, file.path); checkDirectory(ctx.cwd)
  if (file.parent && !safeFileTarget(ctx.cwd, file.parent)) throw changed()
  const current = fstatSync(fd, { bigint: true })
  if (!regular(current) || !sameVersion(file.info, current)) throw changed()
  const size = Number(current.size), raw = size <= scratch.length ? scratch.subarray(0, size) : Buffer.allocUnsafe(size)
  readBytes(fd, raw)
  return mapBytes(file.path, raw, excluded)
}
function readCandidate(ctx: ProjectionContext, file: Candidate, scratch: Buffer, excluded: ExcludedFiles, done: Completion<FileOutline>) {
  check(ctx); assertAllowed(ctx, file.path)
  open(file.full, readFlags, (error, fd) => {
    if (error) { done(error); return }
    let result: FileOutline | undefined, failure: unknown
    try { result = readOpened(ctx, file, fd, scratch, excluded) } catch (e) { failure = e }
    finally { try { closeSync(fd) } catch (e) { failure = e } }
    done(failure, result)
  })
}

// Newly copied files can take milliseconds just to open on Windows. These short-lived threads only open names
// already admitted by the Host. The Host validates, reads and hashes each descriptor itself. Node closes all
// worker-owned descriptors on exit, including on an error or a revoked task. No thread survives the invocation.
const openWindowsFiles = `
  const { parentPort, workerData } = require('node:worker_threads')
  const { openSync, closeSync } = require('node:fs')
  const next = new Int32Array(workerData.queue), handles = [], ready = []
  // Each opener takes another path as soon as its previous OS open completes.
  for (;;) {
    const index = Atomics.add(next, 0, 1)
    if (index >= workerData.paths.length) break
    let fd = -1
    try { fd = openSync(workerData.paths[index], workerData.flags); handles.push(fd) } catch { /* Retry on the Host. */ }
    ready.push(index, fd)
    if (ready.length === 8) { parentPort.postMessage(ready); ready.length = 0 }
  }
  if (ready.length) parentPort.postMessage(ready)
  parentPort.once('message', () => { for (const fd of handles) if (fd >= 0) closeSync(fd) })
  parentPort.postMessage([])
`
let openingThreads = 0
const maxOpeningThreads = Math.min(6, Math.floor(availableParallelism() / 2))
async function readColdBatch(ctx: ProjectionContext, files: Candidate[], scratch: Buffer, excluded: ExcludedFiles, parallel: boolean) {
  const ordinary = (group: Candidate[]) => batchIO<Candidate, FileOutline>(group, (file, done) => readCandidate(ctx, file, scratch, excluded, done))
  if (!parallel || files.length < 128 || files.reduce((total, f) => total + Number(f.info.size), 0) < mebibyte) return ordinary(files)
  const count = Math.max(0, maxOpeningThreads - openingThreads)
  if (!count) return ordinary(files)
  const next = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)), paths = files.map(f => f.full)
  const results: PromiseSettledResult<FileOutline>[] = new Array(files.length), retries: Promise<void>[] = [], exits: Promise<void>[] = []
  const stop = () => { Atomics.store(next, 0, files.length) }
  function readOnHost(index: number) {
    return new Promise<void>(resolve => {
      const done: Completion<FileOutline> = (error, value) => {
        results[index] = error ? { status: 'rejected', reason: error } : { status: 'fulfilled', value: value! }
        resolve()
      }
      try { readCandidate(ctx, files[index]!, scratch, excluded, done) }
      catch (e) { done(e) }
    })
  }
  async function hostLane() {
    for (let i = Atomics.add(next, 0, 1); i < files.length; i = Atomics.add(next, 0, 1)) await readOnHost(i)
  }
  ctx.signal.addEventListener('abort', stop, { once: true })
  try {
    check(ctx)
    for (let n = 0; n < count; n++) {
      let worker: Worker
      try {
        worker = new Worker(openWindowsFiles, { eval: true, execArgv: [], trackUnmanagedFds: true,
          workerData: { paths, queue: next.buffer, flags: readFlags } })
      } catch { break }
      openingThreads++
      exits.push(new Promise<void>(resolve => {
        worker.on('message', (ready: number[]) => {
          if (!ready.length) { worker.postMessage('release'); return }
          for (let p = 0; p < ready.length; p += 2) {
            const i = ready[p]!, fd = ready[p + 1]!
            if (fd < 0) { retries.push(readOnHost(i)); continue }
            try { results[i] = { status: 'fulfilled', value: readOpened(ctx, files[i]!, fd, scratch, excluded) } }
            catch (e) { results[i] = { status: 'rejected', reason: e } }
          }
        })
        // A failed worker releases its descriptors. Any unreported indices get a checked Host retry below.
        worker.once('error', () => {})
        worker.once('exit', () => { openingThreads--; resolve() })
      }))
    }
    if (!exits.length) return ordinary(files)
    // The existing libuv pool starts opening while the workers start. Index order is retained for ranking.
    await Promise.all([...exits, ...Array.from({ length: 4 }, hostLane)])
    await Promise.all(retries)
    check(ctx)
    for (let i = 0; i < results.length; i++) if (!results[i]) await readOnHost(i)
    return results
  } finally {
    ctx.signal.removeEventListener('abort', stop)
  }
}

/** Rank source and tests related to seed files without publishing workbench read receipts.
 * @param ctx Live read permissions; the caller admits the tree and each seed.
 * @param args Project-relative seeds, optional lexical query, and candidate buckets.
 * @returns An authorized, byte-bounded map and its displayed frontier.
 */
export async function projectMap(ctx: ProjectionContext, args: HippoProjectMapArgs): Promise<ProjectMapResult> {
  try { return await computeMap(ctx, args, true) }
  catch (e) {
    if (e instanceof MapWorkerUnavailable) return computeMap(ctx, args, false)
    if (!(e instanceof HippoError) || e.code !== 'PROJECTION_CHANGED') throw e
    // Re-enumerate and hash the current version. A second concurrent change produces an explicit retry error.
    return computeMap(ctx, args, false)
  }
}
async function computeMap(ctx: ProjectionContext, args: HippoProjectMapArgs, useWorkers: boolean) {
  check(ctx)
  if (!Array.isArray(args.seeds) || !args.seeds.length) throw unavailable()
  if (args.seeds.length > 5 || (args.query_terms !== undefined && (!Array.isArray(args.query_terms) || args.query_terms.length > 8 ||
    args.query_terms.some(t => typeof t !== 'string' || t.length > 128 || [...t].length < 3 || [...t].length > 64)))) {
    throw new HippoError('PROJECTION_ARGS', 'Use 1–5 seeds and up to 8 query terms of 3–64 characters.')
  }
  const inputs = args.seeds.map(checkedName)
  for (const seed of inputs) assertAllowed(ctx, seed)
  checkDirectory(ctx.cwd)
  const requested = [...new Set(inputs.map(path => diskName(ctx, path)))].sort(byName)
  // Git history and cold source I/O are independent. If Git outlasts the scan, release the handles and take a
  // fresh snapshot after it completes. Hot maps and small trees can wait before opening their source files.
  let finished = false
  const stopGit = new AbortController()
  const gitContext = { ...ctx, signal: AbortSignal.any([ctx.signal, stopGit.signal]) }
  const lookup = history(gitContext).then(value => { finished = true; return { value } }, error => { finished = true; return { error } })
  const past = {
    ready: () => finished,
    async get() {
      const result = await lookup
      check(ctx)
      if ('error' in result) throw result.error
      return result.value
    }
  }
  async function scan() {
    const lease: ScanLease = { reader: nativeBatch(ctx), useWorkers }
    try { return await scanMap(ctx, args, requested, past, lease) }
    finally { try { await lease.finish?.() } finally { lease.reader?.close() } }
  }
  try {
    if (warmRoots.has(ctx.cwd)) await past.get()
    else await Promise.resolve()
    const first = await scan()
    if (first) return first
    await past.get()
    return (await scan())!
  } finally {
    if (!finished) { stopGit.abort(); await lookup }
  }
}
interface ScanLease {
  reader: ReturnType<typeof nativeBatch>
  useWorkers: boolean
  finish?: (discard?: boolean) => Promise<void>
  verify?: () => Promise<void>
}
async function scanMap(ctx: ProjectionContext, args: HippoProjectMapArgs, requested: string[], historyLookup: { ready(): boolean; get(): ReturnType<typeof history> },
  lease: ScanLease) {
  let native = (warmRoots.get(ctx.cwd) ?? Infinity) <= nativeFileLimit ? lease.reader : undefined
  const seedSet = new Set(requested), excluded: ExcludedFiles = new Map()
  let files = new Map<string, FileOutline>()
  const pins = new Map<string, Candidate>(), denied = new Set<string>()
  let examined = 0, candidates = 0, partial = false
  const rememberDenial = (path: string) => { denied.add(path.toLowerCase()); denied.add(posix.basename(path).toLowerCase()) }
  const pending: CandidatePath[] = []
  const previous = previousScans.get(ctx.cwd)
  let nextPaths: CandidatePath[] | undefined
  function prepare(names: CandidatePath[], reader: NonNullable<ScanLease['reader']>, knownNames: boolean) {
    const workers = acquireMapWorkers()
    if (!workers) return
    const stopped = new Int32Array(new SharedArrayBuffer(4)), slots = new BigUint64Array(new SharedArrayBuffer(names.length * 8))
    const stop = () => Atomics.store(stopped, 0, 1)
    ctx.signal.addEventListener('abort', stop, { once: true })
    let opening: Promise<boolean> | undefined
    lease.finish = async discard => {
      try { await opening } finally {
        for (const h of slots) if (h) { if (discard) reader.discard(Number(h)); else reader.own(Number(h)) }
        ctx.signal.removeEventListener('abort', stop)
        workers.release()
        delete lease.finish; delete lease.verify
      }
    }
    const allowed = grants(ctx, names.map(path => path.path)), entries: PinnedEntry[] = []
    const parents = new Map<string, boolean>([['', true]])
    function parentAllowed(path: string): boolean {
      const cached = parents.get(path)
      if (cached !== undefined) return cached
      const slash = path.lastIndexOf('/')
      const value = parentAllowed(slash < 0 ? '' : path.slice(0, slash)) && ctx.allowed(path)
      parents.set(path, value)
      return value
    }
    for (let index = 0; index < names.length; index++) {
      const path = names[index]!
      if (!allowed.has(path.path) || knownNames && !parentAllowed(path.parent)) continue
      const parent = reader.directory(path.parent)
      if (parent !== undefined) entries.push({ index, parent, name: posix.basename(path.path) })
    }
    const shared = { handles: slots.buffer, cancelled: stopped.buffer }
    const queued: number[][] = []
    let consume: ((indices: number[]) => void) | undefined
    const ready = (indices: number[]) => { if (consume) consume(indices); else queued.push(indices) }
    check(ctx)
    // Open authorized names while the Host enumerates the directory again. Reads require a matching new listing.
    if (knownNames) {
      opening = workers.run({ ...shared, action: 'open', entries }, ready)
      void opening.catch(() => {}) // Joined on use or cleanup if discovery fails.
    }
    let inspected: PinnedEntry[] | undefined
    lease.verify = async () => {
      inspected ??= entries.filter(entry => reader.takeVerification(Number(slots[entry.index])))
      if (await workers.run({ ...shared, action: 'verify', entries: inspected })) throw changed()
      check(ctx)
    }
    return { names, slots, stop, async read(onReady: (indices: number[]) => void) {
      consume = onReady
      for (const indices of queued) consume(indices)
      queued.length = 0
      opening ??= workers.run({ ...shared, action: 'open', entries }, ready)
      await opening
    } }
  }
  let early: ReturnType<typeof prepare>
  function enqueue(path: string, explicit: boolean) {
    ctx.signal.throwIfAborted()
    try {
      if (explicit && (localPath(ctx.cwd, path) !== path || !safeFileTarget(ctx.cwd, path))) throw unavailable()
      const known = previous?.byPath.get(path)
      if (!explicit && known && !known.seed) { pending.push(known); candidates++; return }
      const full = join(ctx.cwd, path)
      if (explicit && !stat(full)) return
      const parent = posix.dirname(path)
      pending.push({ path, full, parent: parent === '.' ? '' : parent, seed: explicit }); candidates++
    } catch (e) {
      if (!explicit && e instanceof HippoError && e.code === 'TRUST_DENIED') { rememberDenial(path); return }
      if (explicit || !ignorable(e)) throw e
    }
  }
  async function readBatch(paths: CandidatePath[]) {
    check(ctx)
    const entries = await batchIO(paths, fileStatus), filesToRead: Candidate[] = []
    check(ctx)
    const allowed = grants(ctx, paths.map(p => p.path))
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i]!, status = entries[i]!
      if (!allowed.has(path.path)) {
        if (path.seed) throw new HippoError('TRUST_DENIED', 'Workspace read permission denied.')
        rememberDenial(path.path); continue
      }
      if (status.status === 'rejected') throw status.reason
      if (!regular(status.value)) { if (path.seed) throw unavailable(); continue }
      if (status.value.size > BigInt(mebibyte)) { if (path.seed) throw largeSeed(); continue }
      if (examined === fileLimit) { partial = true; break }
      examined++
      filesToRead.push({ ...path, info: status.value })
    }
    // Each callback uses the scratch space synchronously. The pool only opens files, with no source reads before authorization.
    const scratch = Buffer.allocUnsafe(64 * 1024)
    const results = await readColdBatch(ctx, filesToRead, scratch, excluded, !!lease.reader && !warmRoots.has(ctx.cwd))
    check(ctx)
    for (let i = 0; i < results.length; i++) {
      const file = filesToRead[i]!, result = results[i]!
      if (result.status === 'rejected') {
        if (!file.seed && result.reason instanceof HippoError && result.reason.code === 'TRUST_DENIED') { rememberDenial(file.path); continue }
        if (file.seed || !ignorable(result.reason)) throw result.reason
        if (excluded.has(file.path)) pins.set(file.path, file)
        continue
      }
      files.set(file.path, result.value)
      pins.set(file.path, file)
    }
  }
  async function flush(count = nativeFileLimit) {
    check(ctx)
    const names = pending.splice(0, count)
    function permitted(p: CandidatePath, decisions: ReadonlySet<string>) {
      if (decisions.has(p.path)) return true
      if (p.seed) throw new HippoError('TRUST_DENIED', 'Workspace read permission denied.')
      rememberDenial(p.path); return false
    }
    function authorized(group: CandidatePath[]) {
      const allowed = grants(ctx, group.map(p => p.path))
      return group.filter(p => permitted(p, allowed))
    }
    let paths: CandidatePath[] = []
    if (early && (early.names.length !== names.length || !names.every((p, i) => p.path === early!.names[i]!.path))) {
      await lease.finish?.(true); early = undefined
    }
    const batch = early ?? (lease.useWorkers && native && names.length >= 64 ? prepare(names, native, false) : undefined)
    if (batch && native) {
      const reader = native, admitted = new Set(authorized(names)), indexed = new Map<number, FileOutline | 'excluded' | 'skipped'>()
      let failure: { reason: unknown } | undefined
      const deferred: Promise<void>[] = []
      const inspect = (indices: number[]) => {
        if (failure) return
        try {
          check(ctx)
          const current = grants(ctx, indices.map(i => names[i]!.path))
          const deadline = performance.now() + 8
          for (let at = 0; at < indices.length; at++) {
            if (at && performance.now() >= deadline) {
              deferred.push(yieldTurn().then(() => inspect(indices.slice(at))))
              break
            }
            const i = indices[at]!
            const path = names[i]!, h = Number(batch.slots[i])
            if (!h || !admitted.has(path) || !permitted(path, current)) continue
            reader.own(h)
            try {
              const file = reader.file(path, h, excluded)
              if (file) indexed.set(i, file)
            } finally { if (!reader.owns(h)) batch.slots[i] = 0n }
          }
        } catch (reason) { failure = { reason }; batch.stop() }
      }
      try { await batch.read(inspect) } finally {
        for (let start = 0; start < deferred.length;) {
          const pending = deferred.slice(start)
          start += pending.length
          await Promise.all(pending)
        }
      }
      if (failure) throw failure.reason
      check(ctx)
      for (let i = 0; i < names.length; i++) {
        const path = names[i]!, file = indexed.get(i)
        if (!admitted.has(path)) continue
        if (!file) { paths.push(path); continue }
        if (file === 'skipped') continue
        examined++
        if (file !== 'excluded') files.set(path.path, file)
      }
      nextPaths = names
      if (!paths.length) return
    } else if (native) {
      let lane = 0, at = nativeGroupSize, current = authorized(names.slice(0, at)), nextOpen = native.open(current, lane)
      try {
        // Make each group's first real decisions while the preceding permitted paths are opening. No bytes are
        // read in those workers. After the wait, both the current reads and the next opens need live grants again.
        let following = at < names.length ? authorized(names.slice(at, at + nativeGroupSize)) : []
        for (;;) {
          const opened = await nextOpen
          check(ctx)
          const more = at < names.length, next = more ? authorized(following) : []
          if (more) {
            lane = 1 - lane; nextOpen = native.open(next, lane); at += nativeGroupSize
          }
          const upcoming = at < names.length ? names.slice(at, at + nativeGroupSize) : []
          let permits = grants(ctx, [...current, ...upcoming].map(p => p.path))
          following = upcoming.filter(p => permitted(p, permits))
          check(ctx)
          let deadline = performance.now() + 8
          for (let i = 0; i < current.length; i++) {
            const path = current[i]!, openedFile = opened[i]!
            if (performance.now() >= deadline) {
              await yieldTurn(); check(ctx)
              permits = grants(ctx, current.slice(i).map(p => p.path)); deadline = performance.now() + 8
            }
            if (!permitted(path, permits)) continue
            const h = openedFile.status === 'fulfilled' ? openedFile.value : undefined
            const indexed = h === undefined ? undefined : native.file(path, h, excluded)
            if (!indexed) { paths.push(path); continue }
            if (indexed === 'skipped') continue
            examined++
            if (indexed !== 'excluded') files.set(path.path, indexed)
          }
          if (!more) break
          current = next
        }
      } finally { await nextOpen } // Collect outstanding handles before outer cleanup on revocation or cancellation.
      if (!paths.length) return
    } else paths = authorized(names)
    await readBatch(paths)
  }
  for (const seed of requested) enqueue(seed, true)
  if (!pending.length) throw unavailable()
  if (lease.useWorkers && native && previous && previous.paths.length >= 128) early = prepare(previous.paths, native, true)
  const knownNames = [...graphs.values()].reverse().map(graph => graph.buckets)
  const pinnedEntries = (path: string) => lease.reader?.entries(path)
  for (const path of projectFiles(ctx, requested, rememberDenial, knownNames, pinnedEntries)) {
    if (seedSet.has(path)) continue
    enqueue(path, false)
    // Enumerate a small, previously seen workspace completely before taking any file handle. A larger tree
    // immediately releases its directory handles and uses the bounded portable batches throughout.
    if (lease.reader && pending.length > nativeFileLimit) {
      await lease.finish?.(true); early = undefined; lease.reader.close(); lease.reader = native = undefined
    }
    if (!native && pending.length > nativeFileLimit) await flush()
    if (partial) break
  }
  if (!native && lease.reader && candidates <= nativeFileLimit && pending.length) {
    // On small cold projects, the pinned and portable readers can inspect disjoint sets at the same time.
    // Join both before returning errors or releasing handles, and restore discovery order for deterministic ranking.
    const tail = nativeGroupSize * 2
    if (pending.length > tail) {
      const orderedPaths = pending.slice()
      const portable = flush(pending.length - tail)
      native = lease.reader
      const lanes = await Promise.allSettled([portable, flush()])
      for (const lane of lanes) if (lane.status === 'rejected') throw lane.reason
      const ordered = new Map<string, FileOutline>()
      for (const { path } of orderedPaths) {
        const file = files.get(path)
        if (file) ordered.set(path, file)
      }
      files = ordered
      nextPaths = orderedPaths
    } else {
      if (!historyLookup.ready()) return
      check(ctx); native = lease.reader
    }
  }
  while (pending.length && !partial) await flush()
  if (!historyLookup.ready()) return
  const past = await historyLookup.get()
  if (!native) checkDirectory(ctx.cwd)
  const seeds = requested.filter(path => files.has(path))
  if (!seeds.length) throw unavailable()
  const directories = new Set<string>()
  const all = [...pins.values()]
  for (let at = 0; at < all.length; at += 384) {
    const group = all.slice(at, at + 384), statuses = await batchIO(group, fileStatus)
    check(ctx)
    for (let i = 0; i < group.length; i++) {
      const pin = group[i]!, { path, parent, seed } = pin, status = statuses[i]!
      if (status.status === 'rejected') throw status.reason
      const current = status.value
      if (parent && !directories.has(parent)) {
        if (!safeFileTarget(ctx.cwd, parent)) throw changed()
        directories.add(parent)
      }
      if (!regular(current)) { if (seed) throw changed(); files.delete(path); excluded.delete(path) }
      else if (!sameVersion(current, pin.info)) throw changed()
    }
  }
  function discardDenied() {
    check(ctx)
    const allowed = grants(ctx, [...new Set([...requested, ...files.keys(), ...excluded.keys()])])
    for (const seed of requested) if (!allowed.has(seed)) throw new HippoError('TRUST_DENIED', 'Workspace read permission denied.')
    let removed = false
    for (const path of excluded.keys()) if (!allowed.has(path)) { rememberDenial(path); excluded.delete(path); removed = true }
    for (const path of files.keys()) if (!allowed.has(path)) {
      rememberDenial(path); files.delete(path); removed = true
    }
    return removed
  }
  for (;;) {
    const same = previous && files.size === previous.digests.size && [...files].every(([name, file]) => previous.digests.get(name) === file.sha256)
    const key = same ? previous.graph : graphKey(files), graph = graphs.get(key) ?? buildStaticGraph(files)
    // Without co-change history, equal authorized bytes and display inputs determine the complete projection.
    const request = denied.size || past?.commits.length ? '' : hash('sha256',
      JSON.stringify([seeds, args.query_terms ?? [], args.include_tests !== false, !!args.include_acceptance, partial]))
    const result = same && previous.answer?.request === request ? copyMap(previous.answer.result) :
      renderMap(files, graph, rank(files, graph, past?.commits ?? [], seeds, args.query_terms ?? []), seeds, args, partial, denied)
    // A revocation during enumeration or ranking invalidates the candidate's influence, as well as its row.
    await lease.verify?.()
    native?.verify()
    if (discardDenied()) continue
    check(ctx)
    for (const [name, file] of files) retain(outlines, outlineKey(name, file.sha256), file, 1024)
    retain(graphs, key, graph, 8)
    if (past) retain(histories, past.key, past.commits, 8)
    for (const { sha, code } of excluded.values()) retain(classified, sha, code, 1024)
    retain(warmRoots, ctx.cwd, candidates, 8)
    if (nextPaths && candidates <= nativeFileLimit) {
      const digests = same ? previous.digests : new Map([...files].map(([path, file]) => [path, file.sha256]))
      const paths = nextPaths.filter(p => files.has(p.path) || excluded.has(p.path))
      const byPath = new Map(paths.map(p => [p.path, p]))
      const answer = request ? { answer: { request, result: copyMap(result) } } : {}
      retain(previousScans, ctx.cwd, { paths, byPath, digests, graph: key, ...answer }, 8)
    } else previousScans.delete(ctx.cwd)
    return result
  }
}
