import { execFile } from 'node:child_process'
import { join } from 'node:path'

const prefix = 'hippo-dpapi-v1:'

/** Only explicit Hippo-managed references use the current Windows user's DPAPI. */
export function desktopReference(ref: string): boolean {
  return process.platform === 'win32' && /^HIPPO_DESKTOP_[0-9A-F]{32}$/.test(ref)
}

function crypt(operation: 'Protect' | 'Unprotect', bytes: string): Promise<string> {
  const program = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); [Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::" + operation + "($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))"
  return new Promise((resolve,reject) => {
    const child=execFile(program,['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:15000,maxBuffer:100000},(error,out) => {
      if(error) reject(new Error('Windows credential protection is unavailable for this user'))
      else resolve(out.trim())
    })
    child.stdin?.on('error',()=>{ /* execFile reports a terminated process. */ })
    child.stdin?.end(bytes)
  })
}

export async function protectDesktopSecret(value: string) {
  return prefix + await crypt('Protect',Buffer.from(value,'utf8').toString('base64'))
}

export async function readDesktopSecret(value: string) {
  if (!value.startsWith(prefix)) return value
  return Buffer.from(await crypt('Unprotect',value.slice(prefix.length)),'base64').toString('utf8')
}
