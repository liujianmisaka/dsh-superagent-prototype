/** Independent DeepSeek Harness plugin. SuperAgent is an optional workspace publisher. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SkillProvider } from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-workspace'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { SkillLibrary } from './library.ts'
import { registerHttp } from './http.ts'
import type { SkillManagerService } from './types.ts'
export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { skillManager: SkillManagerService }
}
export const name = 'dsh-skill-manager'
export const inject = ['skills', 'agents', 'workspaceRegistry']

/** A disabled name still wins against the filesystem source but neither invocation surface can load it. */
export function provider(library: SkillLibrary, session?: string): SkillProvider {
  const key = 'dsh-skill-manager'
  return {
    name: key,
    async list({ cwd, host }) {
      if (host !== undefined) return []
      const workspace = library.workspaceFor(cwd, session)
      const locked = library.lockedFor(session)
      const live = library.selection(workspace)
      const selection = locked ? [
        ...(await library.loadSnapshot(workspace, locked)).map(s => ({ ...s, enabled: true })),
        ...live.filter(s => !locked.some(l => l.name === s.name)).map(s => ({ ...s, enabled: false })),
      ] : live
      return selection.map(({ name, enabled, metadata, id, revision, directory }) => ({
        name, description: enabled ? metadata.description : 'Disabled in Skill Manager',
        provider: key, source: 'runtime', rank: -1000, locator: { workspace, id, revision },
        ...(enabled ? { resourceBase: { kind: 'directory' as const, path: directory } } : {}),
        invocation: { modelInvocable: enabled && metadata.modelInvocable, userInvocable: enabled && metadata.userInvocable },
      }))
    },
    async get(candidate, { cwd, host }) {
      if (host !== undefined || !candidate.invocation.modelInvocable && !candidate.invocation.userInvocable) return
      const { workspace, id, revision } = candidate.locator as { workspace: string; id: string; revision: number }
      if (library.workspaceFor(cwd, session) !== workspace) return
      const locked = library.lockedFor(session)
      if (locked) {
        const pin = locked.find(item => item.id === id && item.revision === revision)
        if (!pin) return
        const [skill] = await library.loadSnapshot(workspace, [pin])
        return { name: candidate.name, description: candidate.description, invocation: candidate.invocation, source: candidate.source,
          provider: key, resourceBase: candidate.resourceBase, content: skill!.content }
      }
      const selected = library.selection(workspace).find(item => item.id === id)
      if (!selected?.enabled || selected.revision !== revision) return
      const skill = (await library.resolve(workspace, [{ id }]))[0]!
      if (!library.selection(workspace).some(e => e.id === id && e.enabled && e.revision === revision)) return
      return { name: candidate.name, description: candidate.description, invocation: candidate.invocation, source: candidate.source,
        provider: key, resourceBase: candidate.resourceBase, content: skill.content }
    },
  }
}

export function apply(ctx: Context) {
  const library = new SkillLibrary(join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'skill-manager'),
    () => ctx.workspaceRegistry.list())
  ctx.effect(() => () => library.close())
  ctx.provide('skillManager', library)
  const mount = (scope: Context, session?: string) => scope.skills.registerProvider(control => {
    const release = library.subscribe(control.invalidate)
    control.signal.addEventListener('abort', release, { once: true })
    return provider(library, session)
  })
  mount(ctx)
  // Preset filesystem providers live closer to the agent than the host catalog.
  const mounted = new Map<Agent, () => Promise<void>>()
  const attach = async (agent: Agent) => {
    if (mounted.has(agent)) return
    const binding = agent.ctx.inject(['skills'], scope => { mount(scope, agent.id) })
    mounted.set(agent, async () => { await binding.dispose() })
    await binding
  }
  ctx.on('agent/created', async ({ agent }) => { await attach(agent) })
  ctx.on('agent/disposed', async ({ agent }) => {
    const release = mounted.get(agent)
    mounted.delete(agent)
    await release?.()
  })
  ctx.effect(() => async () => { await Promise.all([...mounted.values()].map(release => release())); mounted.clear() })
  for (const agent of ctx.agents.list()) void attach(agent).catch(error => ctx.logger.warn('Could not attach skill provider: %s', String(error)))
  ctx.inject(['webServer'], scope => { scope.effect(() => registerHttp(scope, library)) })
}
