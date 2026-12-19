import { expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { AgentModel, modelSelectionProjectionDefinition as projection, type Agent, type ModelSelectionProjectionState } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel } from '../src/app/role-models.ts'

function fixture() {
  const resolve = vi.fn(async value => value)
  const flush = vi.fn(async () => {})
  const ctx = { llm: { resolveCallConfig: resolve }, sessionPersistence: { flush } } as unknown as Context
  const events: SessionEvent[] = []
  let state: ModelSelectionProjectionState = { lastUsed: null, pending: null }
  const session = {
    snapshotEvents: () => events,
    requestHeader: () => state.lastUsed && { config: state.lastUsed },
    append(type: string, data: unknown) {
      const event = { type, data } as SessionEvent
      events.push(event)
      state = projection.apply(state, event)
      return event
    },
  } as unknown as Session
  const options = { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') }
  const agent = { session, model: new AgentModel(() => state, session, options) } as unknown as Agent
  return { ctx, agent, options, resolve, flush, events }
}

it('uses the role model through the rc.4 selection projection without inheriting effort or mutating the host', async () => {
  const { ctx, agent, options, events, flush } = fixture()
  const role = { provider: 'worker-provider', model: 'worker-model' }
  await initializeRoleModel(ctx, agent, role)
  const prepared = agent.model.current()!
  expect(prepared).toEqual(role)
  expect(options).toMatchObject({ provider: 'host', model: 'default', reasoningEffort: 'high' })
  expect(events.map(event => event.type)).toEqual(['model/selection'])
  expect(flush).toHaveBeenCalledOnce()
  agent.session.append('request/header', { header: { config: prepared }, reason: 'initial' })
  expect(agent.model.current()).toEqual(role)
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  agent.model.select(manual)
  expect(prepared).toEqual(role)
  expect(agent.model.current()).toEqual(manual)
})

it('lets a manual choice made during validation win', async () => {
  const { ctx, agent, flush } = fixture()
  const pending = initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  const manual = { provider: 'manual', model: 'two' }
  agent.model.select(manual)
  await pending
  expect(agent.model.current()).toEqual(manual)
  expect(flush).not.toHaveBeenCalled()
})

it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, resolve } = fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else agent.model.select(existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
  expect(agent.model.current()).toEqual(existing)
})

it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, events } = fixture()
  await initializeRoleModel(ctx, agent, null)
  expect(agent.model.current()).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(events).toHaveLength(0)
})
