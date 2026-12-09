/** Drive exactly one installation. Playwright stays in the test runner. */
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const checkout = resolve(import.meta.dirname, '../../../../..')
const preview = process.env.HIPPO_TEST_PREVIEW
const index = preview && JSON.parse(readFileSync(join(preview,'preview.json'),'utf8'))
if (index && !/^[a-f0-9]{64}$/u.test(index.current)) throw Error('Invalid test preview generation')
const portable = index?.carrier ?? process.env.HIPPO_TEST_INSTALL
if (index && process.env.HIPPO_TEST_INSTALL && resolve(portable)!==resolve(process.env.HIPPO_TEST_INSTALL)) throw Error('Different test carriers selected')
export const appRoot = portable ? join(resolve(portable), 'app') : checkout
const workingApp = index ? join(resolve(preview),'g-'+index.current,'app') : appRoot
export const here = portable ? join(workingApp,'apps/cli/integrations/hippocampus/workbench') : import.meta.dirname
export const packaged = Boolean(portable)
export const python = portable ? join(portable,'python/python.exe') : join(checkout,'../hippocampus-runtime/.venv/Scripts/python.exe')
export const electronDir = portable ? join(portable,'electron') : join(checkout,'apps/desktop/node_modules/electron')
export const playwright = createRequire(join(checkout,'apps/web/package.json'))('playwright')

// The product and its test fixtures see only bundled tools and the OS. The testing process already has its driver.
if (portable) {
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') ?? 'PATH'
  process.env[pathKey] = ['bin','shell','git/cmd','python'].map(part => join(portable,part))
    .concat(join(process.env.SystemRoot,'System32'),process.env.SystemRoot).join(';')
}

/** Observe actual file-backed modules in the packaged host, including scripts loaded before this extension. */
export function traceInstall(output) {
  if (!portable) return []
  const probe = join(output,'module-origins.mjs')
  writeFileSync(probe, [
    "import { Session } from 'node:inspector'",
    "import { writeFileSync } from 'node:fs'",
    "import { fileURLToPath } from 'node:url'",
    "import { join } from 'node:path'",
    "export const name='offline-module-audit'",
    "export function apply(){const paths=new Set(), inspector=new Session(); inspector.connect()",
    "inspector.on('Debugger.scriptParsed', ({params}) => {if(params.url?.startsWith('file:'))paths.add(fileURLToPath(params.url))})",
    "inspector.post('Debugger.enable');process.once('exit',()=>writeFileSync(join(import.meta.dirname,'modules-'+process.pid+'.json'),JSON.stringify([...paths].sort()))) }",
  ].join('\n'))
  const layer = join(output,'module-origins.yml')
  writeFileSync(layer,"- insert:\n    - id: offline-module-audit\n      name: './module-origins.mjs'\n")
  return ['--plugin-patch',layer]
}
