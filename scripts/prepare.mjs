// The pre-install checks use only Node built-ins. Run from the checkout root.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const [mode, argument] = process.argv.slice(2)
const stamp = 'node_modules/.dsh-superagent-build.json'
const skill = 'packages/dsh-skill-manager'
const outputs = ['lib/index.js', 'lib/client.js', 'lib/github-watch.js', 'lib/feishu-watch.js',
  skill + '/lib/index.js', skill + '/lib/client.js']
const text = path => readFileSync(path, 'utf8')
function nonempty(path) {
  const stats = statSync(path, { throwIfNoEntry: false })
  return stats?.isFile() && stats.size > 0
}

function files(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(item => item.isFile()).map(item => join(item.parentPath, item.name)).sort()
}
function digest(paths) {
  const hash = createHash('sha256')
  for (const path of paths) hash.update(path).update('\0').update(readFileSync(path)).update('\0')
  return hash.digest('hex')
}
function installed(pkg) {
  for (const [name, version] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    try {
      const actual = JSON.parse(text('node_modules/' + name + '/package.json')).version
      if (!actual || /^\d/.test(version) && actual !== version) return false
    } catch { return false }
  }
  return nonempty('node_modules/@deepseek-ai/dsh/lib/bin.js') && nonempty('node_modules/.bin/tsdown' + (process.platform === 'win32' ? '.cmd' : ''))
}
function inspect() {
  const pkg = JSON.parse(text('package.json'))
  if (!/^pnpm@\d+\.\d+\.\d+$/.test(pkg.packageManager)) throw Error('package.json 中缺少明确的 pnpm 版本。')
  const deps = digest(['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'])
  let old
  try { old = JSON.parse(text(stamp)) } catch { /* First launch or interrupted write. */ }
  const lock = 'node_modules/.pnpm/lock.yaml'
  const valid = installed(pkg)
  const needsInstall = !valid || (old ? old.deps !== deps :
    !existsSync(lock) || text(lock).replaceAll('\r\n', '\n') !== text('pnpm-lock.yaml').replaceAll('\r\n', '\n'))
  const source = digest(['tsdown.config.ts', 'tsconfig.json', skill + '/package.json',
    ...files('src'), ...files('packages/panel-ui'), ...files(skill + '/src')])
  const key = deps + source
  if (mode === 'check' && needsInstall) return { action: 'install', manager: pkg.packageManager, key }
  if (!valid) throw Error('依赖仍不完整，请检查 pnpm 安装输出、开发依赖和锁文件。')
  const complete = outputs.every(nonempty)
  // tsdown also emits shared chunks with generated names. A missing chunk must trigger a build.
  const artifacts = complete ? digest([...files('lib'), ...files(skill + '/lib')].filter(p => p.endsWith('.js'))) : ''
  if (mode === 'built') {
    if (argument !== key) throw Error('构建期间源码或依赖发生变化，请重新启动。')
    if (!complete) throw Error('构建后仍缺少插件文件，请检查 pnpm build 的输出。')
    writeFileSync(stamp, JSON.stringify({ deps, source, artifacts }))
  }
  const ready = complete && old?.source === source && old.artifacts === artifacts
  return { action: ready ? 'ready' : 'build', manager: pkg.packageManager, key }
}

// Harness may rewrite the original JSON patch as YAML. Read only the launcher settings.
async function profile(dir) {
  const file = join(dir, 'cordis.patch.yml')
  if (!existsSync(file)) throw Error('已有配置目录缺少 cordis.patch.yml，请检查 DSH_HOME 和配置名称，或从备份恢复。')
  const raw = text(file)
  let rows
  try { rows = JSON.parse(raw) } catch {
    try { rows = (await import('yaml')).parse(raw) }
    catch { throw Error('无法读取已有的 cordis.patch.yml，请检查配置格式。') }
  }
  const config = Array.isArray(rows) && rows.find(r => r?.id === 'dsh-superagent')?.config
  // A classic GitHub profile may specify only the state directory.
  if (!config?.stateDir)
    throw Error('已有配置中没有 SuperAgent 数据目录，请核对配置名称。不会覆盖已有数据。')
  return { multi: !!config.multiProject, repository: config.localRepository, ref: config.localRef, state: config.stateDir }
}

try {
  if (!['check', 'built', 'profile'].includes(mode)) throw Error('未知检查操作。')
  console.log(JSON.stringify(mode === 'profile' ? await profile(resolve(argument)) : inspect()))
} catch (error) {
  console.error('SuperAgent 启动检查失败。' + error.message)
  process.exitCode = 1
}
