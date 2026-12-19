import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, type NetworkInterfaceInfo } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { isLanAddress, selectLanAddress } from '../src/lan.ts'

it.skipIf(process.platform !== 'win32')('keeps PowerShell launches local unless opted in and passes the whole address to Harness', () => {
  const root = mkdtempSync(join(tmpdir(), 'LAN profile '))
  try {
    const cli = join(root, 'node_modules/@deepseek-ai/dsh')
    const script = join(root, 'scripts/dsh-superagent.ps1')
    for (const dir of ['profiles/superagent-projects', 'lib', 'scripts', 'node_modules/@deepseek-ai/dsh/lib']) {
      mkdirSync(join(root, dir), { recursive: true })
    }
    copyFileSync(join(import.meta.dirname, '../scripts/dsh-superagent.ps1'), script)
    writeFileSync(join(root, 'lib/index.js'), '')
    writeFileSync(join(cli, 'package.json'), '{"version":"test"}')
    writeFileSync(join(cli, 'lib/bin.js'), 'console.log(JSON.stringify(process.argv.slice(2)))')
    writeFileSync(join(root, 'scripts/lan.mjs'), "console.log(process.argv[2] ?? '10.1.2.3')")
    const run = (...args: string[]) => spawnSync('pwsh', ['-NoProfile', '-File', script, 'start', '-MultiProject', ...args],
      { env: { ...process.env, DSH_HOME: root }, encoding: 'utf8' })
    const launch = (...args: string[]) => {
      const result = run(...args)
      expect(result.status, result.stderr).toBe(0)
      return JSON.parse(result.stdout.trim().split('\n').at(-1)!)
    }
    const profile = ['--profile', 'superagent-projects']
    expect(launch()).toEqual([...profile, '--no-open'])
    expect(run('-BindAddress', '10.0.0.4').status).not.toBe(0)
    expect(launch('-Lan')).toContain('10.1.2.3')
    expect(launch('-Lan', '-BindAddress', '10.0.0.4', '-Port', '4289')).toEqual([
      ...profile, '--patch', join(root, 'scripts/lan.patch.yml'), '--host', '10.0.0.4', '--port', '4289', '--no-open'
    ])
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 20_000)

const entry = (address: string, internal = false) => ({ address, internal }) as NetworkInterfaceInfo
const adapters = {
  Ethernet: [entry('192.168.5.81'), entry('fe80::1234')],
  'vEthernet (WSL)': [entry('172.30.112.1')],
  docker0: [entry('172.17.0.1')],
  Mihomo: [entry('198.18.0.1')],
  tun0: [entry('10.1.2.3')],
  local: [entry('127.0.0.1', true), entry('10.0.0.5', true)]
}

it('accepts only canonical RFC 1918 IPv4 literals', () => {
  for (const address of ['10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.0.1']) expect(isLanAddress(address)).toBe(true)
  for (const address of ['172.15.0.1', '172.32.0.1', '192.169.0.1', '192.168.1.257', '10.1', '10.0.0.01',
    '0.0.0.0', 'localhost', '169.254.1.1', '::', '::ffff:192.168.1.2', '100.64.0.1', '8.8.8.8']) expect(isLanAddress(address)).toBe(false)
})

it('discovers a single LAN IP and requires a manual choice for multiple candidates', () => {
  expect(selectLanAddress(undefined, adapters)).toBe('192.168.5.81')
  const multiple = { ...adapters, 'Wi-Fi': [entry('10.0.0.2')] }
  expect(() => selectLanAddress(undefined, multiple)).toThrow(/192\.168\.5\.81.*10\.0\.0\.2/)
  expect(selectLanAddress('10.0.0.2', multiple)).toBe('10.0.0.2')
  expect(() => selectLanAddress(undefined, {})).toThrow('none')
})

it('rejects unassigned, public, wildcard and internal addresses even when explicitly requested', () => {
  for (const address of ['', '0.0.0.0', '198.18.0.1', '192.168.5.99', '127.0.0.1', '10.0.0.5']) {
    expect(() => selectLanAddress(address, adapters)).toThrow('assigned')
  }
})
