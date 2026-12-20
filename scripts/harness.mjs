// Use the same Node and pnpm entry in the checkout, in plugin operations and in Harness itself.
// Passing absolute paths as separate arguments avoids shell interpretation and PATH lookups.
import { runCli } from '../node_modules/@deepseek-ai/dsh/lib/bin.js'

const [pnpm] = process.argv.splice(2, 1)
await runCli({ packageManager: { command: process.execPath, args: [pnpm],
  env: { pnpm_config_pm_on_fail: 'ignore' } } })
