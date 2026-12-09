import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { manageSkills } from './skill-settings.ts'

// FileShare.Read allows a skill to be read while Windows refuses directory moves.
async function withOpenReader(path, action) {
  const script = [
    "$file = [IO.File]::Open($env:HIPPO_TEST_SKILL_FILE, 'Open', 'Read', 'Read')",
    "try { [Console]::WriteLine('ready'); [Console]::Out.Flush(); [Console]::ReadLine() | Out-Null } finally { $file.Dispose() }",
  ].join('\n')
  const reader = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, HIPPO_TEST_SKILL_FILE: path }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  })
  const finished = once(reader, 'close')
  const lines = createInterface({ input: reader.stdout })
  const unlock = () => { if (!reader.stdin.writableEnded) reader.stdin.end('\n') }
  try {
    const ready = await lines[Symbol.asyncIterator]().next()
    assert.equal(ready.value, 'ready')
    await action(unlock)
  } finally {
    unlock()
    lines.close()
    assert.equal((await finished)[0], 0)
  }
}

test('Windows can disable a skill after a temporary read lock and preserves it under a persistent lock', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'hippo-skill-setting-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const project = join(root, 'project'), source = join(root, 'receipt')
  await Promise.all([mkdir(project), mkdir(source)])
  const text = '---\nname: receipt\n---\nRead the local receipt.\n'
  await writeFile(join(source, 'SKILL.md'), text)
  const manage = body => manageSkills(join(root, 'home'), { scope: 'project', project, name: 'receipt', ...body })
  await manage({ action: 'install', source })
  const enabled = join(project, '.agents', 'skills', 'receipt', 'SKILL.md')
  const disabled = join(project, '.agents', 'hippo-disabled-skills', 'receipt', 'SKILL.md')
  await withOpenReader(enabled, async () => {
    await assert.rejects(manage({ action: 'toggle', enabled: true }), /Windows 无法移动技能目录/)
    assert.equal(await readFile(enabled, 'utf8'), text)
    await assert.rejects(readFile(disabled), { code: 'ENOENT' })
  })
  await withOpenReader(enabled, async unlock => {
    const release = setTimeout(unlock, 180)
    try { await manage({ action: 'toggle', enabled: true }) } finally { clearTimeout(release) }
  })
  assert.equal(await readFile(disabled, 'utf8'), text)
  await assert.rejects(readFile(enabled), { code: 'ENOENT' })
})
