import { pluginList } from './manifests.ts'
import type { PluginProject, PluginView, ActivePlugins } from './stages.ts'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { bundle, canonical, digest, inside, locations, message } from './scan.ts'
import { effective, type Candidate, type Entry, type Library, type LockedSkill, type ManagedSkill, type Mutation,
  type Registration, type Revision, type Scan, type SkillManagerService, type SkillRef, type Workspace } from './types.ts'

type Catalog = Pick<Library, 'entries' | 'generation'>
const workspaceId = (path: string) => digest(canonical(path))
const findEntry = (entries: Entry[], workspace: string, name: string) =>
  entries.find(entry => entry.workspace === workspace && entry.name === name)
const version = (entry: Entry, revision: number) => {
  const found = entry.history.find(item => item.revision === revision)
  if (!found) throw new Error('Unknown revision')
  return found
}

export class PluginConflict extends Error {}

/** A directory shared by profiles holds immutable packages and an optimistic SQLite catalog. */
export class SkillLibrary implements SkillManagerService {
  private readonly db: DatabaseSync
  private readonly pluginProjects = new Map<string, PluginProject>()
  registerPluginProject(project: PluginProject) {
    const id = workspaceId(project.stateDir)
    if (this.pluginProjects.has(id)) throw new Error('Duplicate plugin project')
    this.pluginProjects.set(id, project)
    return () => { this.pluginProjects.delete(id) }
  }
  private pluginProject(id: string) {
    const project = this.pluginProjects.get(id)
    if (!project) throw new Error('Unknown plugin project')
    return project
  }
  scanPlugins(id: string) {
    const scan = this.pluginProject(id).scan
    if (!scan) throw new Error('Plugin scanning requires a local project')
    return scan()
  }
  private readPlugins(id: string, revision?: number): ActivePlugins {
    if (revision === 0) return { revision: 0, plugins: [] }
    const row = revision === undefined
      ? this.db.prepare('SELECT revision, value FROM plugin_version WHERE project=? ORDER BY revision DESC LIMIT 1').get(id)
      : this.db.prepare('SELECT revision, value FROM plugin_version WHERE project=? AND revision=?').get(id, revision)
    if (!row && revision !== undefined) throw new Error('Unknown plugin version')
    return { revision: Number(row?.revision ?? 0), plugins: row ? JSON.parse(String(row.value)) : [] }
  }
  activePlugins(stateDir: string) {
    const { revision, plugins } = this.readPlugins(workspaceId(stateDir))
    return { revision, plugins: plugins.filter(row => row.enabled) }
  }
  plugins(id: string, revision?: number): PluginView {
    const { scan } = this.pluginProject(id)
    const history = this.db.prepare('SELECT revision, savedAt FROM plugin_version WHERE project=? ORDER BY revision DESC').all(id)
      .map(row => ({ revision: Number(row.revision), savedAt: String(row.savedAt) }))
    history.push({ revision: 0, savedAt: '' })
    return { local: !!scan, history, revision: history[0]!.revision, plugins: this.readPlugins(id, revision ?? history[0]!.revision).plugins }
  }
  savePlugins(id: string, base: number, draft: unknown) {
    this.pluginProject(id)
    const plugins = pluginList.parse(draft)
    const value = JSON.stringify(plugins)
    if (value.length > 1000000) throw new Error('Plugin list exceeds 1000000 characters')
    // Compare and append in one SQLite statement, including writes by other profiles.
    const result = this.db.prepare(`INSERT INTO plugin_version(project,revision,savedAt,value)
      SELECT ?,?,?,? WHERE COALESCE((SELECT MAX(revision) FROM plugin_version WHERE project=?),0)=?`)
      .run(id, base + 1, new Date().toISOString(), value, id, base)
    if (!result.changes) throw new PluginConflict('Plugins changed. Reload before saving.')
    return this.plugins(id)
  }
  private readonly projects = new Set<Registration>()
  private readonly tokens = new Map<string, Candidate>()
  private scanning?: Promise<Scan>
  private readonly timer: NodeJS.Timeout
  private readonly changes = new Set<() => void>()
  private readonly home: string
  readonly root: string
  constructor(path: string, private readonly workspaces: () => { title: string; path: string }[] = () => [], home = homedir()) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    this.root = realpathSync(path)
    this.home = realpathSync(home)
    this.db = new DatabaseSync(join(this.root, 'registry.sqlite'))
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS plugin_version (
        project TEXT NOT NULL, revision INTEGER NOT NULL, savedAt TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY(project,revision));
      CREATE TABLE IF NOT EXISTS catalog (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL, entries TEXT NOT NULL);
      INSERT OR IGNORE INTO catalog VALUES (1,0,'[]');`)
    // A different Harness profile using this DSH_HOME can change the same library.
    const version = () => this.db.prepare('PRAGMA data_version').get()!.data_version
    let seen = version()
    this.timer = setInterval(() => {
      const current = version()
      if (seen !== current) { seen = current; this.notify() }
    }, 2000).unref()
  }
  close() { clearInterval(this.timer); this.db.close() }
  subscribe(callback: () => void) {
    this.changes.add(callback)
    return () => { this.changes.delete(callback) }
  }
  private notify() { for (const fn of this.changes) { try { fn() } catch (error) { console.warn('Skill refresh failed', error) } } }
  registerWorkspace(workspace: Registration) {
    const project = { ...workspace, path: realpathSync(workspace.path) }
    this.projects.add(project)
    this.notify()
    return () => { this.projects.delete(project); this.notify() }
  }
  spaces(): Workspace[] {
    const result = new Map<string, Workspace>()
    for (const w of this.workspaces()) {
      if ([...this.projects].some(project => project.stateDir && inside(project.stateDir, w.path))) continue
      const id = workspaceId(w.path)
      result.set(id, { id, title: w.title, path: w.path })
    }
    for (const project of this.projects) {
      const id = workspaceId(project.path)
      result.set(id, { id, title: project.title, path: project.path })
    }
    return [...result.values()]
  }
  lockedFor(session?: string) {
    if (session) for (const project of this.projects) {
      if (project.ownsSession?.(session)) return project.lockedSkills?.(session)
    }
  }
  workspaceFor(cwd?: string, session?: string) {
    if (session) {
      for (const project of this.projects) if (project.ownsSession?.(session)) return workspaceId(project.path)
    }
    if (!cwd) return ''
    return [...this.projects].filter(project => inside(project.path, cwd)).sort((a, b) => b.path.length - a.path.length)
      .map(project => workspaceId(project.path))[0] ?? this.spaces().filter(w => inside(w.path, cwd)).sort((a, b) => b.path.length - a.path.length)[0]?.id ?? ''
  }
  private checkWorkspace(id: string) {
    if (id && !this.spaces().some(w => w.id === id)) throw new Error('Workspace unavailable')
  }
  private catalog(): Catalog {
    const row = this.db.prepare('SELECT * FROM catalog WHERE id=1').get()!
    return { generation: Number(row.generation), entries: JSON.parse(String(row.entries)) }
  }
  list(): Library {
    const workspaces = this.spaces()
    const { entries, generation } = this.catalog()
    const pluginProjects = [...this.pluginProjects].map(([id, { title, workspacePath }]) =>
      ({ id, title, workspace: workspacePath ? workspaceId(workspacePath) : undefined }))
    return { generation, workspaces, pluginProjects, entries: entries.filter(e => !e.workspace || workspaces.some(w => w.id === e.workspace)) }
  }
  private commit(state: Catalog) {
    const result = this.db.prepare('UPDATE catalog SET generation=generation+1,entries=? WHERE id=1 AND generation=?')
      .run(JSON.stringify(state.entries), state.generation)
    if (!result.changes) throw new Error('Library changed. Refresh and retry.')
    this.notify()
  }
  discover(scope: string): Promise<Scan> {
    if (this.scanning) throw new Error('A scan is in progress')
    return this.scanning = this.scan(scope).finally(() => { this.scanning = undefined })
  }
  private async scan(scope: string): Promise<Scan> {
    if (scope !== '*') this.checkWorkspace(scope)
    const roots = [{ id: '', path: this.home, title: 'Global' }, ...this.spaces()].filter(w => scope === '*' || scope === w.id)
    const { entries } = this.catalog()
    const items: Candidate[] = [], errors: Scan['errors'] = []
    const warn = (path: string, cause: unknown) => { if (errors.length < 100) errors.push({ path, message: message(cause) }) }
    for (const workspace of roots) {
      try {
        for (const location of await locations(workspace, warn)) {
          if (items.length >= 1000) { warn(workspace.path, 'Scan limited to 1000 results'); break }
          try {
            const { metadata } = await bundle(location.path)
            const entry = findEntry(entries, workspace.id, metadata.name)
            const current = entry && version(entry, entry.current)
            const status = !current ? 'new' : entry!.deleted ? 'deleted' : current.hash === metadata.hash ? 'same'
              : canonical(current.path) === canonical(location.path) ? 'changed' : 'conflict'
            const candidate: Candidate = { ...metadata, ...location, token: randomUUID(), status }
            items.push(candidate)
            this.tokens.set(candidate.token, candidate)
            if (this.tokens.size > 4000) this.tokens.delete(this.tokens.keys().next().value!)
          } catch (error) { warn(location.path, error) }
        }
      } catch (error) { warn(workspace.path, error) }
    }
    return { items, errors }
  }
  private directory(entry: Entry, rev: Revision) { return join(this.root, 'packages', entry.id, rev.folder) }
  async change(generation: number, action: Mutation): Promise<Library> {
    const state = this.catalog()
    if (generation !== state.generation) throw new Error('Library changed. Refresh and retry.')
    if (action.kind === 'adopt') {
      const candidate = this.tokens.get(action.token)
      if (!candidate) throw new Error('Scan expired. Scan again.')
      this.checkWorkspace(candidate.workspace)
      const workspace = action.global ? '' : candidate.workspace
      const existing = findEntry(state.entries, workspace, candidate.name)
      if (existing?.deleted) throw new Error('Restore this skill first')
      const entry = existing ?? { id: randomUUID(), name: candidate.name, workspace, enabled: false, deleted: false, current: 0, history: [], policies: {} } as Entry
      const current = existing && version(existing, existing.current)
      if (current?.hash === candidate.hash) return this.list()
      if (current && canonical(current.path) !== canonical(candidate.path)) throw new Error('Name conflict with another source. Rename the incoming skill.')
      const { metadata, files } = await bundle(candidate.path)
      if (metadata.hash !== candidate.hash) throw new Error('Source changed. Scan again.')
      const saved = entry.history.find(v => v.hash === metadata.hash)
      if (saved) {
        await this.read(entry, saved, workspace)
        entry.current = saved.revision
        this.commit(state)
        return this.list()
      }
      const revision: Revision = { ...metadata, folder: randomUUID(), revision: entry.history.length + 1,
        source: candidate.source, path: candidate.path, created: new Date().toISOString() }
      const parent = join(this.root, 'packages', entry.id)
      await mkdir(parent, { recursive: true, mode: 0o700 })
      const stage = await mkdtemp(join(parent, '.staging-'))
      let published = false
      try {
        for (const file of files) {
          const path = join(stage, file.path)
          if (file.data) await writeFile(path, file.data, { mode: file.mode, flag: 'wx' })
          else await mkdir(path, { mode: file.mode })
        }
        if ((await bundle(stage)).metadata.hash !== metadata.hash) throw new Error('Copy verification failed')
        this.checkWorkspace(candidate.workspace)
        await rename(stage, this.directory(entry, revision))
        published = true
        entry.history.push(revision)
        entry.current = revision.revision
        if (!existing) state.entries.push(entry)
        this.commit(state)
      } catch (error) {
        await rm(published ? this.directory(entry, revision) : stage, { force: true, recursive: true })
        throw error
      }
    } else {
      const entry = state.entries.find(e => e.id === action.id)
      if (!entry) throw new Error('Unknown skill')
      this.checkWorkspace(entry.workspace)
      if (action.kind === 'configure') {
        if (entry.deleted) throw new Error('Restore this skill first')
        this.checkWorkspace(action.workspace)
        if (entry.workspace && entry.workspace !== action.workspace) throw new Error('Private skill belongs to another project')
        if (action.pin !== null) version(entry, action.pin)
        if (entry.workspace === action.workspace) {
          if (action.mode === 'inherit') throw new Error('Select an explicit state for this skill')
          entry.enabled = action.mode === 'on'
          if (action.pin !== null) entry.current = action.pin
        } else if (action.mode === 'inherit' && action.pin === null) delete entry.policies[action.workspace]
        else entry.policies[action.workspace] = { mode: action.mode, pin: action.pin }
      } else {
        entry.deleted = action.kind === 'delete'
        entry.enabled = false
        entry.policies = {}
      }
      this.commit(state)
    }
    return this.list()
  }

  /** Private entries shadow globals. Disabled entries deliberately mask the native filesystem provider too. */
  selection(workspace: string) {
    const entries = this.catalog().entries
    const winners = new Map(entries.filter(entry => !entry.workspace).map(entry => [entry.name, entry]))
    if (workspace) for (const entry of entries) if (entry.workspace === workspace && (!entry.deleted || !winners.has(entry.name)))
      winners.set(entry.name, entry)
    return [...winners.values()].map(entry => {
      const { enabled, revision } = effective(entry, workspace)
      const metadata = version(entry, revision)
      return { id: entry.id, name: entry.name, enabled, revision, metadata, directory: this.directory(entry, metadata) }
    })
  }
  private async read(entry: Entry, rev: Revision, workspace: string): Promise<ManagedSkill> {
    const directory = this.directory(entry, rev)
    const { content, metadata } = await bundle(directory)
    if (metadata.hash !== rev.hash) throw new Error('Managed files have changed: ' + entry.name)
    return { name: entry.name, workspace, id: entry.id, hash: rev.hash, revision: rev.revision, directory, metadata: rev, content }
  }
  querySkills(workspace: string) {
    this.checkWorkspace(workspace)
    const entries = new Map(this.catalog().entries.map(e => [e.id, e]))
    return this.selection(workspace).flatMap(({ id, name, enabled, metadata, revision }) => {
      const entry = entries.get(id)
      if (!entry || entry.deleted) return []
      return [{ id, name, enabled, revision, scope: entry.workspace ? 'project' as const : 'global' as const,
        description: metadata.description, modelInvocable: metadata.modelInvocable,
        versions: entry.history.map(h => h.revision) }]
    })
  }
  async readSkill(workspace: string, binding: SkillRef) {
    const [skill] = await this.resolve(workspace, [binding])
    if (!skill?.metadata.modelInvocable) throw new Error('Skill forbids model invocation')
    const { id, name, revision, content } = skill
    return { id, name, revision, content }
  }
  async resolve(workspace: string, bindings: SkillRef[]) {
    this.checkWorkspace(workspace)
    const { entries } = this.catalog()
    const selection = this.selection(workspace)
    const resolved: ManagedSkill[] = []
    for (const binding of bindings) {
      const skill = selection.find(item => item.id === binding.id && item.enabled)
      if (!skill) throw new Error('Missing or disabled skill: ' + binding.id)
      const entry = entries.find(e => e.id === binding.id)!
      resolved.push(await this.read(entry, version(entry, binding.revision ?? skill.revision), workspace))
    }
    return resolved
  }
  async snapshot(workspace: string, bindings: SkillRef[]): Promise<LockedSkill[]> {
    return (await this.resolve(workspace, bindings)).map(({ id, name, revision, hash }) => ({ id, name, workspace, revision, hash }))
  }
  async loadSnapshot(workspace: string, locked: LockedSkill[]) {
    this.checkWorkspace(workspace)
    const { entries } = this.catalog()
    const resolved: ManagedSkill[] = []
    for (const item of locked) {
      const entry = entries.find(e => e.id === item.id && (!e.workspace || workspace === e.workspace))
      if (!entry || item.workspace !== workspace || entry.name !== item.name) throw new Error('Invalid snapshot reference')
      const rev = version(entry, item.revision)
      if (rev.hash !== item.hash) throw new Error('Snapshot mismatch')
      resolved.push(await this.read(entry, rev, workspace))
    }
    return resolved
  }
  async inspect(id: string, revision: number) {
    const entry = this.list().entries.find(e => e.id === id)
    if (!entry) throw new Error('Unknown skill')
    const rev = version(entry, revision)
    const pkg = await bundle(this.directory(entry, rev))
    if (pkg.metadata.hash !== rev.hash) throw new Error('Managed files have changed')
    return { content: pkg.content, files: pkg.files.filter(f => f.data).map(f =>
      ({ path: f.path, bytes: f.data!.length, hash: digest(f.data!.toString('base64')) })) }
  }
}
