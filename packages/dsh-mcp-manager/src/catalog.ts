import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-mcp-manager'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defaults, serverName, type Connection, type Policy } from './config.ts'
import { Vault, type Sealed } from './vault.ts'
import { resources, Gate } from './instance.ts'

export function publicName(server: string, raw: string) {
  const name = 'mcp__' + server + '__' + raw
  if (/^[A-Za-z0-9_-]{1,64}$/.test(name)) return name
  const hash = createHash('sha256').update(server + '\0' + raw).digest('hex').slice(0,12)
  return name.replace(/[^A-Za-z0-9_-]/g,'_').slice(0,51) + '_' + hash
}

export class Service {
  policies = new Map<string,Policy>()
  native = new Map<string,ToolDefinition>()
  state = 'offline'
  offered = new Set<string>()
  raw = new Map<string,string>()
  gate = new Gate()
  private projectGates = new Map<string,Gate>()
  async schedule<T>(project: string, limit: number, signal: AbortSignal, body: () => Promise<T>) {
    const gate = this.projectGates.get(project) ?? new Gate()
    this.projectGates.set(project,gate)
    try { return await gate.run(limit,signal,()=>this.gate.run(this.limit,signal,body)) }
    finally { if (!gate.active && !gate.pending) this.projectGates.delete(project) }
  }
  get pending() {
    return this.gate.pending + [...this.projectGates.values()].reduce((n,g)=>n+g.pending,0)
  }
  constructor(readonly id: string, readonly name: string, readonly owner: string, readonly config?: Connection, readonly sealed?: Sealed) {}
  policy(scope: string): Policy {
    return this.policies.get(scope) ?? this.policies.get(this.owner) ?? { ...defaults, mode:this.config ? 'worker' : 'shared' }
  }
  get loader() {
    const tool = this.native.get(publicName(this.name,'load_tools'))
    return tool?.guidance?.section === 'mcp:' + this.name + ':tools' ? tool : undefined
  }
  get limit() {
    const p = this.policy(this.owner)
    return p.mode === 'exclusive' ? 1 : p.limit
  }
  matches(name: string) { return name.startsWith('mcp__' + this.name + '__') || resources.includes(name) }
}

export interface RecordEntry {
  at: number; workspace: string; ticket?: string; agent: string; server: string; tool: string; elapsed: number; result: string
}
export class Catalog {
  readonly services = new Map<string,Service>()
  readonly vault: Vault
  private db: DatabaseSync
  revision = randomUUID()
  closed = false
  constructor(file: string) {
    this.vault = new Vault(file)
    this.db = new DatabaseSync(file)
    this.db.exec('CREATE TABLE IF NOT EXISTS servers(id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS calls(id INTEGER PRIMARY KEY, workspace TEXT, data TEXT NOT NULL)')
    for (const row of this.db.prepare('SELECT * FROM servers').all()) {
      const {name,owner,config,sealed,policies,offered,raw} = JSON.parse(String(row.data))
      const server = new Service(String(row.id),name,owner,config,sealed)
      server.policies = new Map(policies)
      server.offered = new Set(offered)
      server.raw = new Map(raw)
      this.services.set(server.id,server)
    }
  }
  save(s: Service) {
    const {name,owner,config,sealed,policies,offered,raw} = s
    this.db.prepare('INSERT OR REPLACE INTO servers VALUES (?,?)').run(s.id,JSON.stringify({
      name,owner,config,sealed,policies:[...policies],offered:[...offered],raw:[...raw],
    }))
    this.services.set(s.id,s)
    this.revision = randomUUID()
  }
  remove(s: Service) {
    this.db.prepare('DELETE FROM servers WHERE id=?').run(s.id)
    this.services.delete(s.id)
    this.revision = randomUUID()
  }
  record(entry: RecordEntry) {
    if (this.closed) return
    this.db.prepare('INSERT INTO calls(workspace,data) VALUES (?,?)').run(entry.workspace, JSON.stringify(entry))
    this.db.exec('DELETE FROM calls WHERE id <= (SELECT max(id)-2000 FROM calls)')
  }
  recent(scope: string): RecordEntry[] {
    return this.db.prepare('SELECT data FROM calls WHERE workspace=? OR ?=\'\' ORDER BY id DESC LIMIT 100')
      .all(scope,scope).map(row=>JSON.parse(String(row.data)))
  }
  refresh(ctx?: Context) {
    for (const s of this.services.values()) {
      if (s.config) continue
      s.native.clear()
      s.state = 'offline'
    }
    if (!ctx) return
    const defs = ctx.tools.getAll()
    for (const item of ctx.mcpManager.list()) {
      if (!item.configured || !serverName.safeParse(item.name).success) continue
      const id = 'native:' + item.name
      const s = this.services.get(id) ?? new Service(id,item.name,'')
      this.services.set(id,s)
      s.state = item.status.state
      if (s.state !== 'connected') continue
      for (let def of defs) if (s.matches(def.name)) {
        // Execution-host registries decorate the root entry. The agent's own
        // registry must be able to select its own execution host.
        while (def.origin) def = def.origin
        s.native.set(def.name,def)
      }
    }
  }
  close() { this.closed = true; this.db.close() }
}
