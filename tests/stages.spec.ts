import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { defaults, StageConflict, WorkflowStages } from '../src/app/stages.ts'
import { Store } from '../src/app/store.ts'
import { Prompts } from '../src/app/prompts.ts'
import { resolveSkills, STAGES, type StageOverrides } from '../src/stages.ts'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'stage test ')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('applies project guidance to built-ins without shadowing team skills', () => {
  const overrides: StageOverrides = {}
  const review = () => resolveSkills(defaults, overrides, ['stage-review']).find(item => item.stage === 'review')!
  expect(resolveSkills(defaults, overrides, []).map(row => row.stage)).toEqual(STAGES)
  expect(review()).toMatchObject({ name: 'stage-stage-review', sources: ['builtin'] })
  overrides.review = { mode: 'extend', content: 'Test v2' }
  expect(review().content).toBe(defaults.review + '\n\nTest v2')
  overrides.review.mode = 'replace'
  expect(review()).toMatchObject({ content: 'Test v2', sources: ['project'] })
  delete overrides.review
  expect(review().content).toBe(defaults.review)
})

it('stores stage guidance independently, including reopen, stale edits and resets', () => {
  const open = () => {
    const store = new Store(join(root, 'db'))
    const prompts = new Prompts(store, () => 100000, () => undefined, () => false, true)
    return { store, prompts, stages: prompts.stages }
  }
  const first = open()
  const overrides = { review: { mode: 'extend', content: 'Check Windows.' } }
  try {
    const { stages, prompts } = first
    prompts.save({ ...prompts.current().config, skills: { legacy: 'Existing' } }, 0, 'panel')
    stages.save({ baseRevision: 0, overrides })
    expect(() => stages.save({ baseRevision: 0, overrides: {} })).toThrow(StageConflict)
    expect(() => stages.save({ baseRevision: 1, overrides: { invalid: {} } })).toThrow()
    expect(() => stages.save({ baseRevision: 1, overrides, plugins: [] })).toThrow()
    expect(() => new WorkflowStages(first.store, () => 10).save({ baseRevision: 1, overrides })).toThrow('limit')
    expect(stages.view([]).history).toHaveLength(2)
    expect(stages.resolve(stages.current(), []).find(row => row.stage === 'review')!.content)
      .toBe(defaults.review + '\n\nCheck Windows.')
  } finally { first.store.close() }
  const second = open()
  try {
    const { stages, prompts } = second
    expect(stages.current()).toEqual({ revision: 1, overrides })
    stages.save({ baseRevision: 1, overrides: stages.view([], 0).overrides })
    expect(stages.view([])).toMatchObject({ revision: 2, overrides: {} })
    expect(stages.view([], 1).overrides).toEqual(overrides)
    expect(prompts.current()).toMatchObject({ revision: 1, config: { skills: { legacy: 'Existing' } } })
  } finally { second.store.close() }
})
