/** Packaged SKILL.md identifiers for roles, steps and fragments. */
export const WORKFLOW_SKILLS = ['analysis', 'planning', 'design', 'implementation', 'testing', 'review', 'refactor', 'documentation', 'delivery'] as const
export type WorkflowSkill = typeof WORKFLOW_SKILLS[number]
