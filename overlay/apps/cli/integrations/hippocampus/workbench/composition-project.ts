/** Resolve a bounded set of project paths, then freeze the readable working-tree bytes. */
import { execFile } from 'node:child_process'
import { posix } from 'node:path'
import { promisify } from 'node:util'
import { fileInfo, fileLimit, hasSecrets, plainDirectory, projectName, readBounded, replyName, samePath, textLimit, usualTextName, utf8 } from './composition-files.ts'
import { scratchBytes, type Scratch } from './composition-scratch.ts'
import { HippoError } from './state.ts'

const exec = promisify(execFile)
const gitEnvironment = () => Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(?:path|pathext|systemroot|windir|systemdrive|comspec|temp|tmp|home|userprofile|localappdata|programfiles)$/iu.test(key)))

async function git(root: string, args: string[], signal: AbortSignal) {
  signal.throwIfAborted()
  return (await exec('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', root, ...args], {
    env: { ...gitEnvironment(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    windowsHide: true, timeout: 30000, maxBuffer: 4_000_000, signal, encoding: 'utf8',
  })).stdout
}

export async function revision(root: string, signal: AbortSignal) {
  try {
    const top = (await git(root, ['rev-parse', '--show-toplevel'], signal)).trimEnd()
    const head = (await git(root, ['rev-parse', '--verify', 'HEAD'], signal)).trim()
    if (samePath(await plainDirectory(top), root) && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(head)) return head
  } catch (e) { signal.throwIfAborted(); throw new HippoError('PROJECT_HEAD', '请选择已有提交的 Git 项目根目录', e) }
  throw new HippoError('PROJECT_HEAD', '请选择已有提交的 Git 项目根目录')
}

export async function cloneStage(source: string, head: string, stage: string, signal: AbortSignal) {
  await git(source, ['clone', '--local', '--quiet', '--shared', '--no-checkout', '--no-recurse-submodules', '--revision=' + head, '--', source, stage], signal)
  if (await revision(stage, signal) !== head) throw new HippoError('PROJECT_HEAD', '隔离工作目录与来源版本不一致')
}

function mentions(prompt: string) {
  const names = new Map<string, string>()
  const looksLikeFile = (name: string) => name.includes('/') || posix.basename(name).includes('.') || usualTextName(name)
  function add(raw: string) {
    const name = raw.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/[.,]+$/u, '')
    if (looksLikeFile(name) && projectName(name) && name.toLowerCase() !== replyName) names.set(name.toLowerCase(), name)
  }
  // Quoting permits spaces and non-ASCII paths. ASCII paths also work next to Chinese prose.
  const rest = prompt.replace(/[\x60"'“‘「]([^\x60"'”’」\r\n]{1,240})[\x60"'”’」]/gu, (all, name: string) => {
    if (!looksLikeFile(name) || !projectName(name.replaceAll('\\', '/').replace(/^\.\//u, ''))) return all
    add(name); return ' '
  })
  for (const match of rest.matchAll(/[A-Za-z0-9_./:\\@+~-]+/gu)) add(match[0])
  for (const word of rest.split(/[\s，。；、（）()【】,;!?！？]/u)) {
    if (/[^\x00-\x7f]/u.test(word) && !word.match(/[A-Za-z0-9_./:\\@+~-]+/gu)?.some(n => looksLikeFile(n) && projectName(n))) add(word)
  }
  return names
}

function rank(path: string, words: Set<string>) {
  const parts = path.toLowerCase().split('/')
  const name = parts.at(-1)!
  const matches = path.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => words.has(word)).length
  return matches * 20 + (/^readme(?:\.|$)/u.test(name) ? 10 : 0) + (parts[0] === 'src' ? 3 : 0) - parts.length
}

async function ignoredPaths(root: string, names: string[], signal: AbortSignal): Promise<Set<string>> {
  if (!names.length) return new Set<string>()
  try {
    const out = await git(root, ['-c', 'core.quotePath=false', 'check-ignore', '--no-index', '--', ...names], signal)
    return new Set(out.split(/\r?\n/u).filter(Boolean))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 1) return new Set<string>()
    if (error instanceof Error && 'code' in error && error.code === 128) {
      // One path through a symlink or submodule can make Git reject a whole batch.
      if (names.length === 1) return new Set(names)
      const middle = Math.floor(names.length / 2)
      const left = await ignoredPaths(root, names.slice(0, middle), signal)
      return new Set([...left, ...await ignoredPaths(root, names.slice(middle), signal)])
    }
    throw error
  }
}

export interface Selection {
  files: Map<string, Buffer | null>
  notice: string
}

/** The frozen bridge JSON-escapes non-ASCII descriptors and caps its complete capsule at 16,000 bytes. */
const descriptorSize = (name: string) => 110 + JSON.stringify(name).replace(/[^\x00-\x7f]/gu, c => 'x'.repeat(c.length * 6)).length

export async function selectFiles(options: { source: string; scratch: Scratch | undefined; prompt: string; reserved: string[]; signal: AbortSignal }): Promise<Selection> {
  const { source, scratch, prompt, signal } = options
  let inventory: string[]
  let scanLimited = false
  if (scratch) inventory = [...scratch.files.keys()]
  else {
    try { inventory = (await git(source, ['ls-files', '--cached', '-z'], signal)).split('\0').filter(Boolean) } catch (e) {
      if (!(e instanceof Error && 'code' in e && e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')) throw e
      inventory = []
      scanLimited = true
    }
  }
  const wanted = mentions(prompt)
  const eligible = [...new Set(inventory.filter(p => projectName(p) && p.toLowerCase() !== replyName && (scratch || usualTextName(p) || wanted.has(p.toLowerCase()))))]
  const known = new Map(eligible.map(name => [name.toLowerCase(), name]))
  const candidates = new Set<string>()
  for (const name of wanted.values()) candidates.add(known.get(name.toLowerCase()) ?? name)
  const lower = prompt.toLowerCase()
  for (const name of eligible) {
    const leaf = posix.basename(name).toLowerCase()
    if (wanted.has(leaf) || (/[^\x00-\x7f ]| /u.test(name) && lower.includes(name.toLowerCase()))) candidates.add(name)
  }
  const mentioned = new Set(candidates)
  const words = new Set(lower.split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 2))
  const ranked = eligible.map(name => ({ name, score: rank(name, words) }))
    .sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  candidates.add(known.get('output.md') ?? 'output.md')
  for (const { name } of ranked) candidates.add(name)

  const files = new Map<string, Buffer | null>()
  const taken = new Set(options.reserved.map(p => p.toLowerCase()))
  let budget = 13_500 - 4_500 - options.reserved.reduce((n, name) => n + descriptorSize(name), 0)
  const omitted: string[] = []
  const list = [...candidates]
  let limited = false
  for (let start = 0; start < list.length; start += 48) {
    // Work stays bounded even in a repository dominated by oversized or unreadable files.
    if (start >= 384 || taken.size >= fileLimit || budget < 112) { limited = true; break }
    const batch = list.slice(start, start + 48)
    const ignored = scratch ? new Set<string>() : await ignoredPaths(source, batch, signal)
    for (const name of batch) {
      signal.throwIfAborted()
      const cost = descriptorSize(name)
      if (cost > budget || taken.size >= fileLimit) { limited = true; if (mentioned.has(name)) omitted.push(name); continue }
      const folded = name.toLowerCase()
      if (folded === 'output.md' && !mentioned.has(name) && [...files.values()].includes(null)) continue
      if (taken.has(folded) || [...taken].some(p => p.startsWith(folded + '/') || folded.startsWith(p + '/'))) continue
      if (ignored.has(name)) { if (mentioned.has(name)) omitted.push(name); continue }
      let bytes: Buffer | undefined
      try {
        if (scratch) bytes = await scratchBytes(scratch, name)
        else {
          const info = await fileInfo(source, name)
          if (info) {
            if (info.size > textLimit) throw new HippoError('COMPOSITION_FILE', '文件超过 64 KiB')
            // Only tracked files enter automatic context. An explicit nonignored file can be untracked.
            if (!known.has(folded) && !mentioned.has(name)) continue
            bytes = await readBounded(source, name)
          }
        }
        if (bytes && hasSecrets(utf8(bytes))) throw new HippoError('COMPOSITION_PRIVATE', '文件可能包含凭据')
      } catch (error) {
        if (scratch && error instanceof HippoError && error.code === 'SCRATCH_CONFLICT') throw error
        signal.throwIfAborted()
        if (mentioned.has(name)) omitted.push(name)
        continue
      }
      if (!bytes && known.has(folded)) { if (mentioned.has(name)) omitted.push(name); continue }
      files.set(name, bytes ?? null)
      taken.add(folded)
      budget -= cost
    }
  }
  const notices: string[] = []
  if (limited || scanLimited) notices.push('本轮只列入 ' + files.size + ' 个项目文件路径。Runtime 每轮最多 64 个路径，任务提示上限为 16,000 字节。可在下一轮点名其他文件。')
  if (omitted.length) notices.push('以下点名文件未纳入可读写范围（受忽略规则、文件类型、大小、凭据筛查或路径上限限制）' + omitted.slice(0, 5).join('、').slice(0, 240))
  return { files, notice: notices.join(' ') }
}

/** Confirm the staged working-tree bytes, absent targets and selected Git revision still describe the source. */
export async function confirmSource(source: string, files: Selection['files'], head: string, signal: AbortSignal) {
  for (const [name, bytes] of files) {
    signal.throwIfAborted()
    const matches = bytes === null ? !await fileInfo(source, name) : bytes.equals(await readBounded(source, name))
    if (!matches) throw new HippoError('PROJECT_CONFLICT', '准备任务时项目文件发生变化，请重新发送')
  }
  if (await revision(source, signal) !== head) throw new HippoError('PROJECT_CONFLICT', '准备任务时项目的 Git 版本发生变化，请重新发送')
}
