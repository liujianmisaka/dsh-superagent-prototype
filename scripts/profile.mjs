// Inspect a Windows launcher profile without loading plugin code or printing private settings.
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, join, relative, resolve } from 'node:path'

const [dir, mode, allowSetup] = process.argv.slice(2)
const manifest = join(dir, 'package.json')
const patch = join(dir, 'cordis.patch.yml')
const root = resolve(import.meta.dirname, '..')
const plugins = new Map([
  ['dsh-superagent', root],
  ['dsh-skill-manager', join(root, 'packages/dsh-skill-manager')],
  ['dsh-mcp-manager', join(root, 'packages/dsh-mcp-manager')],
])
const read = file => readFileSync(file, 'utf8')
const same = (a, b) => !relative(realpathSync.native(a), realpathSync.native(b))

function save(file, original, value) {
  const tmp = file + '.' + randomUUID()
  if (original === undefined) {
    writeFileSync(file, value, { flag: 'wx', mode: 0o600 })
    return
  }
  if (read(file) !== original) throw Error('配置在启动过程中发生变化，请重试。')
  writeFileSync(tmp, value, { flag: 'wx', mode: 0o600 })
  renameSync(tmp, file)
}

async function inspect() {
  const skillsOnly = mode === 'skills' || mode === 'verify-skills'
  const verify = mode === 'verify' || mode === 'verify-skills'
  if (!existsSync(manifest) || !existsSync(join(dir, 'cordis.yml')))
    throw Error('无法确认已有配置，缺少 Harness 配置文件。请核对 DSH_HOME、配置名称和备份。')
  const raw = read(manifest)
  let pkg
  try { pkg = JSON.parse(raw) } catch { throw Error('已有配置的 package.json 损坏，请从备份恢复。') }
  const bundles = pkg.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) throw Error('无法确认已有配置中的 Harness 插件列表。')
  const missing = []
  const register = []
  for (const [name, target] of plugins) {
    if (skillsOnly && name !== 'dsh-skill-manager') continue
    const spec = pkg.dependencies?.[name]
    const installed = join(dir, 'node_modules', name)
    const declared = spec?.startsWith('link:') && resolve(dir, spec.slice(5))
    if (spec && (!declared || existsSync(declared) && !same(declared, target)))
      throw Error(name + ' 已绑定其他安装来源。请检查配置和当前源码目录，未替换原绑定。')
    const linked = declared && existsSync(declared) && existsSync(installed) && same(installed, target) &&
      ['lib/index.js', 'lib/client.js'].every(p => existsSync(join(installed, p)))
    if (!linked) {
      if (verify) throw Error(name + ' 的本地链接无效，请检查目录权限和 pnpm 输出。')
      missing.push(name)
    } else if (!bundles.includes(name)) register.push(name)
  }
  if (verify) {
    // Harness adds a bundle automatically only for newly declared dependencies.
    // Complete interrupted registrations only for verified local plugin links.
    if (register.length) {
      bundles.push(...register)
      save(manifest, raw, JSON.stringify(pkg, null, 2) + '\n')
    }
    return { registered: register }
  }
  if (skillsOnly) return { missing }
  const original = existsSync(patch) ? read(patch) : undefined
  let rows
  try { rows = JSON.parse(original ?? '[]') } catch {
    try { rows = (await import('yaml')).parse(original) }
    catch { throw Error('无法读取已有的 cordis.patch.yml，请检查配置格式。') }
  }
  if (!Array.isArray(rows)) throw Error('已有的 cordis.patch.yml 格式异常，保留原文件。')
  const config = rows.find(r => r?.id === 'dsh-superagent')?.config
  if (config?.stateDir) {
    if (mode === 'configure') throw Error('配置已存在，不可重复创建。')
    return { missing, multi: !!config.multiProject, repository: config.localRepository, ref: config.localRef, state: config.stateDir }
  }
  // Older launchers could leave a web template with an empty patch after "plugin add" failed.
  const name = basename(dir)
  const known = ['superagent-projects','superagent-local'].includes(name) || allowSetup === 'yes' || pkg.dependencies?.['dsh-superagent']
  if (!known || rows.length || pkg.name !== 'dsh-profile-' + name ||
      !bundles.includes('@deepseek-ai/dsh-base') || !bundles.includes('@deepseek-ai/dsh-web-app'))
    throw Error('无法确认已有配置属于未完成的 SuperAgent 初始化，已保留原配置。请核对配置名称。')
  if (mode === 'configure') {
    const settings = JSON.parse(read(0))
    save(patch, original, JSON.stringify(settings, null, 2) + '\n')
  }
  return { missing, pending: true }
}

try { console.log(JSON.stringify(await inspect())) }
catch (error) {
  console.error('SuperAgent 配置检查失败。' + error.message)
  process.exitCode = 1
}
