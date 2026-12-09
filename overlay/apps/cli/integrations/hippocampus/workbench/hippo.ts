/** Hippo's application entry. The native profile supplies built-in DSH services and user extensions. */
import { loadLayeredEnv } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import { join } from 'node:path'
import { Config, startDesktopHost } from './desktop-host.ts'

const config = Config(JSON.parse(process.env.HIPPO_WORKBENCH_CONFIG ?? '{}'))
await runProfile({
  profile: 'hippo-workbench',
  hippocampusWindows: true,
  environment: loadLayeredEnv('dsh'),
  defaultPatchPaths: [join(import.meta.dirname, 'profile.patch.yml')],
  patchFiles: process.argv.slice(2),
  ...(process.env.HIPPO_PNPM ? {packageManager: {command: process.execPath, args: [process.env.HIPPO_PNPM], env: {}}} : {}),
  args: ['--no-open', '--host', '127.0.0.1', '--port', '0'],
  initializeHost: ctx => startDesktopHost(ctx, config),
})
