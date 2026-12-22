/** Profile-local service credentials. Neither command arguments nor the catalog contain tokens. */
import { execFile } from 'node:child_process'
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
type Failure = new (message: string) => Error

function dpapi(value: string, operation: 'Protect' | 'Unprotect', Failure: Failure) {
  const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const command = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    '$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd()); ' +
    '[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::' + operation +
    "($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))"
  return new Promise<string>((resolve, reject) => {
    const failure = () => reject(new Failure('Unable to access Windows credential protection'))
    const child = execFile(executable, ['-NoProfile', '-NonInteractive', '-Command', command],
      { windowsHide: true, timeout: 15000 }, (error, stdout) => {
        if (error || !stdout.trim()) return failure()
        resolve(operation === 'Protect' ? stdout.trim() : Buffer.from(stdout.trim(), 'base64').toString('utf8'))
      })
    child.stdin!.on('error', failure)
    child.stdin!.end(operation === 'Protect' ? Buffer.from(value).toString('base64') : value)
  })
}

/** Windows DPAPI CurrentUser or a private, owner-only file on Unix. */
export class CredentialStore {
  constructor(private readonly root: string, private readonly service: 'jira' | 'gitlab' | 'mcp', private readonly Failure: Failure = Error) {}
  private async file(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new this.Failure('Invalid Provider credential ID')
    const folder = join(this.root, this.service + '-credentials')
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const info = await lstat(folder)
    if (!info.isDirectory() || process.platform !== 'win32' && (info.mode & 0o077 || info.uid !== process.getuid!()))
      throw new this.Failure('Provider credential directory must be private to the service user')
    return join(folder, id)
  }
  async put(id: string, secret: string) {
    const path = await this.file(id)
    const value = process.platform === 'win32' ? await dpapi(secret, 'Protect', this.Failure) : secret
    const temp = path + '.' + randomUUID()
    await writeFile(temp, value, { mode: 0o600, flag: 'wx' })
    try { await rename(temp, path) }
    catch (error) { await unlink(temp).catch(() => {}); throw error }
  }
  async get(id: string) {
    try {
      const path = await this.file(id)
      const info = await lstat(path)
      if (!info.isFile() || process.platform !== 'win32' && (info.mode & 0o077 || info.uid !== process.getuid!())) throw new Error()
      const value = await readFile(path, 'utf8')
      return process.platform === 'win32' ? await dpapi(value, 'Unprotect', this.Failure) : value
    } catch { throw new this.Failure('Provider credential unavailable. Update the token for this account.') }
  }
  async remove(id: string) {
    await unlink(await this.file(id)).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
  }
}
