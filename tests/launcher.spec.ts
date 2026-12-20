import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { gitEnv } from './fixtures/git.ts'

describe.skipIf(process.platform !== 'win32')('PowerShell launcher', () => {
  let root: string, home: string, script: string
  const log = () => readFileSync(join(root, 'calls'), 'utf8').trim().split('\n')
  const patch = () => join(home, 'profiles/superagent-projects/cordis.patch.yml')
  const run = (...args: string[]) => spawnSync('pwsh', ['-NoProfile', '-File', script, ...args], {
    env: gitEnv({ DSH_HOME: home, PATH: root + ';' + process.env.PATH }), encoding: 'utf8', cwd: home, timeout: 20000,
  })
  const ok = (...args: string[]) => {
    const result = run(...args)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    return result.stdout.trim().split('\n').at(-1)!
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), '启动 测试 '))
    home = join(root, 'home')
    script = join(root, 'scripts/dsh-superagent.ps1')
    for (const dir of ['home', 'scripts', 'src', 'packages/dsh-skill-manager/src', 'packages/panel-ui'])
      mkdirSync(join(root, dir), { recursive: true })
    for (const file of ['dsh-superagent.ps1','prepare.mjs'])
      copyFileSync(join(import.meta.dirname, '../scripts', file), join(root, 'scripts', file))
    for (const name of ['tsconfig.json','tsdown.config.ts','packages/dsh-skill-manager/package.json','pnpm-workspace.yaml','pnpm-lock.yaml'])
      writeFileSync(join(root, name), '{}')
    writeFileSync(join(root, 'package.json'), JSON.stringify({ packageManager: 'pnpm@11.7.0', devDependencies: { '@deepseek-ai/dsh': '1.0.0' } }))
    writeFileSync(join(root, 'scripts/lan.mjs'), "console.log(process.argv[2] ?? '10.1.2.3')")
    writeFileSync(join(root, 'pnpm.cmd'), '@node "%~dp0manager.cjs" %*\r\n')
    writeFileSync(join(root, 'manager.cjs'), [
      "const fs = require('fs'), command = process.argv[2]",
      "if (command === '--version') { console.log('11.7.0'); process.exit() }",
      "fs.appendFileSync('calls', process.argv.slice(2).join(' ') + '\\n')",
      "if (fs.existsSync('fail-' + command)) process.exit(2)",
      "if (command === 'install') {",
      "  for (const path of ['node_modules/@deepseek-ai/dsh/lib','node_modules/.bin']) fs.mkdirSync(path,{recursive:true})",
      "  fs.writeFileSync('node_modules/.bin/tsdown.cmd', 'ok')",
      "  fs.copyFileSync('fake.cjs', 'node_modules/@deepseek-ai/dsh/lib/bin.js')",
      "  fs.writeFileSync('node_modules/@deepseek-ai/dsh/package.json', JSON.stringify({version:'1.0.0'}))",
      "} else if (command === 'build') {",
      "  for (const dir of ['lib','packages/dsh-skill-manager/lib']) {",
      "    fs.mkdirSync(dir,{recursive:true})",
      "    for(const name of ['client','index','github-watch','feishu-watch','chunk']) fs.writeFileSync(dir+'/'+name+'.js','ok')",
      "  }",
      "} else process.exit(1)",
    ].join('\n'))
    writeFileSync(join(root, 'fake.cjs'), [
      "const fs = require('fs'), path = require('path'), args = process.argv.slice(2)",
      "const name = args[args.indexOf('--profile')+1]",
      "fs.appendFileSync(path.resolve(__dirname,'../../../../calls'),args.join(' ') + '\\n')",
      "if (args.includes('--dump-config')) fs.mkdirSync(path.join(process.env.DSH_HOME,'profiles',name), {recursive:true})",
      "console.log(JSON.stringify(args))",
    ].join('\n'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('deploys a clean checkout once, reuses the profile and preserves LAN arguments', () => {
    const launch = (...args: string[]) => JSON.parse(ok('start', '-MultiProject', ...args))
    const profile = ['--profile', 'superagent-projects']
    expect(launch()).toEqual([...profile, '--no-open'])
    expect(log().slice(0, 2)).toEqual(['install --frozen-lockfile', 'build'])
    expect(log().filter(line => line.startsWith('plugin '))).toHaveLength(2)
    const original = readFileSync(patch(), 'utf8') + '\n'
    writeFileSync(patch(), original)
    expect(ok('init', '-MultiProject')).toContain('跳过初始化')
    expect(run('start', '-MultiProject', '-BindAddress', '10.0.0.4').status).not.toBe(0)
    expect(launch('-Lan')).toContain('10.1.2.3')
    expect(launch('-Lan', '-BindAddress', '10.0.0.4', '-Port', '4289')).toEqual([
      ...profile, '--patch', join(root, 'scripts/lan.patch.yml'), '--host', '10.0.0.4', '--port', '4289', '--no-open',
    ])
    expect(log().filter(line => line.includes('--dump-config') || line === 'build' || line.startsWith('install '))).toHaveLength(3)
    expect(readFileSync(patch(), 'utf8')).toBe(original)
    ok('install-skills', '-MultiProject')
    expect(log().at(-1)).toContain('dsh-skill-manager')
  }, 45000)

  it('rebuilds on changed sources or missing chunks and reinstalls only for dependency changes or missing tools', () => {
    const init = () => ok('init','-MultiProject')
    init()
    writeFileSync(join(root,'packages/panel-ui/workbench.css'), '/* changed */')
    init()
    rmSync(join(root,'lib/chunk.js'))
    init()
    rmSync(join(root,'packages/dsh-skill-manager/lib/client.js'))
    init()
    expect(log().filter(line => line.startsWith('install '))).toHaveLength(1)
    writeFileSync(join(root,'pnpm-lock.yaml'), 'changed')
    init()
    rmSync(join(root,'node_modules/@deepseek-ai/dsh/lib/bin.js'))
    init()
    expect(log().filter(line => line.startsWith('install '))).toHaveLength(3)
    expect(log().filter(line => line === 'build')).toHaveLength(6)
  }, 45000)

  it('stops on failures and never initializes over orphan state or an incomplete profile', () => {
    for (const command of ['install','build']) {
      const fail = join(root,'fail-'+command)
      writeFileSync(fail,'')
      const result = run('start','-MultiProject')
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain(command === 'install' ? '依赖安装失败' : '构建失败')
      expect(existsSync(patch())).toBe(false)
      rmSync(fail)
    }
    mkdirSync(join(home,'state/superagent-projects'),{recursive:true})
    expect(run('start','-MultiProject').stderr).toContain('发现已有数据')
    mkdirSync(join(home,'profiles/superagent-projects'),{recursive:true})
    expect(run('start','-MultiProject').stderr).toContain('无法确认已有配置')
    expect(log().some(line => line.includes('--profile'))).toBe(false)
  }, 45000)

  it('makes checkout-local pnpm available during plugin installation and restores the environment', () => {
    writeFileSync(join(root,'pnpm.cmd'), '@echo 1.0.0\r\n')
    writeFileSync(join(root,'npm.cmd'), '@node "%~dp0npm.cjs" %*\r\n')
    writeFileSync(join(root,'npm.cjs'), [
      "const fs = require('fs'), path = require('path')",
      "const dir = path.join(process.argv[process.argv.indexOf('--prefix')+1],'node_modules/.bin')",
      "if (!process.argv.includes('pnpm@11.7.0')) process.exit(1)",
      "fs.mkdirSync(dir,{recursive:true})",
      "fs.writeFileSync(path.join(dir,'pnpm.cmd'), '@node \"'+path.join(__dirname,'manager.cjs')+'\" %*\\r\\n')",
    ].join('\n'))
    writeFileSync(join(root,'fake.cjs'), "\nif (!process.env.PATH.includes('.artifacts')) process.exit(1)\n", { flag: 'a' })
    const result = spawnSync('pwsh', ['-NoProfile','-Command',
      '$before=$env:PATH; $oldHome=$env:DSH_HOME; $directory=$PWD.Path; & $env:LAUNCH init -MultiProject; if ($before -cne $env:PATH -or $directory -cne $PWD.Path -or $env:DSH_HOME -cne $oldHome) { exit 2 }'],
    { cwd:home, env:gitEnv({ LAUNCH:script, DSH_HOME:home,
      PATH:root+';'+process.env.PATH }), encoding:'utf8',timeout:20000 })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(log().filter(line=>line.startsWith('plugin '))).toHaveLength(2)
  }, 30000)

  it('refuses concurrent preparation before installing dependencies or touching profiles', () => {
    mkdirSync(join(root,'.artifacts'))
    const result = spawnSync('pwsh',['-NoProfile','-Command',
      '$lock=[IO.File]::Open(".artifacts/launcher.lock","Create","ReadWrite","None"); try { & $env:LAUNCH start -MultiProject } finally { $lock.Dispose() }'],
    { cwd:root, env:gitEnv({ LAUNCH:script, DSH_HOME:home, PATH:root+';'+process.env.PATH }),encoding:'utf8',timeout:15000 })
    expect(result.stderr).toContain('无法锁定启动目录')
    expect(existsSync(join(root,'calls'))).toBe(false)
    expect(existsSync(patch())).toBe(false)
  }, 20000)

  it('uses the caller directory for single-project paths, leaving settings unchanged on conflicting inputs', () => {
    const git = (...args: string[]) => execFileSync('git',args,{cwd:home,env:gitEnv()})
    git('init','-q')
    git('-c','user.name=test','-c','user.email=test@localhost','commit','--allow-empty','-qm','base')
    ok('start','-Repository','.', '-StateDir','custom', '-Port','4096', '-ProfileName','sample')
    const file = join(home,'profiles/sample/cordis.patch.yml')
    const original = readFileSync(file,'utf8')
    expect(JSON.parse(original)).toMatchObject([{ config:{ port:4096, host:'127.0.0.1' } },
      { config:{ localRepository: home, stateDir:join(home,'custom'), localRef:'HEAD' } }])
    expect(run('start','-MultiProject','-ProfileName','sample').status).not.toBe(0)
    expect(readFileSync(file,'utf8')).toBe(original)
    ok('start','-ProfileName','sample')
    const legacy = JSON.stringify([{ id:'dsh-superagent', config:{ stateDir: join(home, 'legacy') } }])
    writeFileSync(file, legacy)
    ok('start','-ProfileName','sample')
    expect(readFileSync(file,'utf8')).toBe(legacy)
  }, 30000)
})
