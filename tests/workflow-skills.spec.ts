import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { Prompts } from '../src/app/prompts.ts'
import { WORKFLOW_SKILLS } from '../src/workflow-skills.ts'

it('loads packaged skills independently from team skills without creating prompt history', () => {
  const root = mkdtempSync(join(tmpdir(), 'bundled-skills-'))
  const store = new Store(join(root,'db'))
  try {
    const prompts = new Prompts(store,()=>100000,()=>undefined,()=>false,true)
    const config = prompts.current().config
    const skills = prompts.workflowSkills({...config, skills:{'workflow-review':'Unrelated team skill'}})
    expect(skills.map(v=>v.id)).toEqual(WORKFLOW_SKILLS)
    expect(skills.find(v=>v.id==='review')).toMatchObject({name:'builtin-workflow-review',content:expect.stringContaining('Review the actual diff')})
    expect(prompts.current().revision).toBe(0)
  } finally {
    store.close()
    rmSync(root,{recursive:true,force:true})
  }
})
