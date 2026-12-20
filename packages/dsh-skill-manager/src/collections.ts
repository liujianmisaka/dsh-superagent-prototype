import { z } from 'zod'

const key = {
  workspace: z.string().max(64),
  name: z.string().max(64).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/),
}
const member = z.strictObject({ id: z.string().uuid(), revision: z.number().int().positive().optional() })
export const collectionChange = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('save-collection'), ...key, title: z.string().trim().min(1).max(120),
    members: z.array(member).min(1).max(64)
      .refine(items => new Set(items.map(m => m.id)).size === items.length, 'Duplicate collection member') }),
  z.strictObject({ kind: z.literal('delete-collection'), ...key }),
])
