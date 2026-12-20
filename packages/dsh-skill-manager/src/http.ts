import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { z } from 'zod'
import { PluginConflict, type SkillLibrary } from './library.ts'
import { parsePlugin } from './manifests.ts'
import { STAGES } from './stages.ts'
import { message } from './scan.ts'

const scope = z.string().max(64)
const revision = z.number().int().positive()
const id = z.string().uuid()
const change = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('adopt'), token: id, global: z.boolean() }),
  z.strictObject({ kind: z.literal('configure'), id, workspace: scope, mode: z.enum(['inherit', 'on', 'off']), pin: revision.nullable() }),
  z.strictObject({ kind: z.enum(['delete', 'restore']), id }),
])
const request = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('plugins'), project: scope, revision: z.number().int().nonnegative().optional() }),
  z.strictObject({ kind: z.literal('plugins-save'), project: scope, baseRevision: z.number().int().nonnegative(), plugins: z.unknown() }),
  z.strictObject({ kind: z.literal('plugins-scan'), project: scope }),
  z.strictObject({ kind: z.literal('plugins-import'), text: z.string().max(100000), stage: z.enum(STAGES) }),
  z.strictObject({ kind: z.literal('scan'), workspace: scope }),
  z.strictObject({ kind: z.literal('inspect'), id, revision }),
  z.strictObject({ kind: z.literal('change'), generation: z.number().int().nonnegative(), action: change }),
])
export function registerHttp(ctx: Context, library: SkillLibrary) {
  const server = ctx.webServer
  const path = '/skill-manager/api'
  return server.register({ kind: 'prefix', path, auth: () => 'required',
    handler: async (req, res) => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      const { host, origin } = req.headers
      const port = server.port === (server.protocol === 'https:' ? 443 : 80) ? '' : ':' + server.port
      const address = server.host === '::1' ? '[::1]' : server.host
      if (!server.port || req.headers['x-skill-manager'] !== '1' ||
        host !== address + port && !(address === '127.0.0.1' && host === 'localhost' + port) ||
        origin !== undefined && origin !== server.protocol + '//' + host) return send(403, { error: 'Same-origin request required' })
      if (req.url !== path) return send(404, { error: 'Unknown route' })
      try {
        if (req.method === 'GET') return send(200, library.list())
        if (req.method !== 'POST') return send(405, { error: 'Unsupported operation' })
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > 4 * 1024 * 1024) return send(413, { error: 'Request too large' })
          chunks.push(Buffer.from(chunk))
        }
        const data = request.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        if (data.kind === 'plugins-import') return send(200, parsePlugin(data.text, data.stage))
        if (data.kind === 'plugins') return send(200, library.plugins(data.project, data.revision))
        if (data.kind === 'plugins-scan') return send(200, await library.scanPlugins(data.project))
        if (data.kind === 'plugins-save') return send(200, library.savePlugins(data.project, data.baseRevision, data.plugins))
        if (data.kind === 'scan') return send(200, await library.discover(data.workspace))
        if (data.kind === 'inspect') return send(200, await library.inspect(data.id, data.revision))
        send(200, await library.change(data.generation, data.action))
      } catch (error) { send(error instanceof PluginConflict ? 409 : 400, { error: message(error).slice(0, 900) }) }
    } })
}
