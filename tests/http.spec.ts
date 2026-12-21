import { expect, it } from 'vitest'
import { z } from 'zod'
import { registerHttp } from '../src/app/http.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
it('requires Harness authentication for panel operations and only exposes a minimal loopback status', async () => {
  let policy!: (request: { method: string; url: URL }) => string
  const ctx = { webServer: { host: '127.0.0.1', register: (route: { auth: typeof policy }) => { policy = route.auth; return () => {} } } }
  registerHttp(ctx as never, {} as HttpHost)
  const access = (method: string, path: string) => policy({ method, url: new URL('http://localhost/orchestrator/api/' + path) })
  expect(access('GET', 'status')).toBe('anonymous')
  expect(access('POST', 'status')).toBe('required')
  expect(access('POST', 'source-preview')).toBe('required')
  for (const path of ['state', 'settings', 'projects', 'issues', 'status/']) expect(access('GET', path)).toBe('required')
  const request = serve({ health: { runtime: { state: 'paused', detail: 'secret' } }, setupProblem: {
    place: 'deployment', code: 'environmentFailed', detail: 'secret', values: { output: 'secret' } } })
  const status = await request('GET', 'status')
  expect(status.status).toBe(200)
  expect(JSON.stringify(status)).not.toContain('secret')
  expect((await request('GET', 'status', undefined, { 'x-orchestrator-request': undefined })).status).toBe(403)
})

/** Mount management HTTP routes on a fake web server and return a request helper that includes default panel headers. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1') {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host, port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('requires native authentication for remote probes and all LAN management operations', () => {
  const host = '192.168.5.81'
  let policy!: (request: { method: string; url: URL; socket?: { remoteAddress: string }; headers: Headers }) => string
  const ctx = { webServer: { host, register: (route: { auth: typeof policy }) => { policy = route.auth; return () => {} } } }
  registerHttp(ctx as never, {} as HttpHost)
  const access = (path: string, remoteAddress?: string) => policy({
    method: 'GET', url: new URL(`http://${host}:3082/orchestrator/api/${path}`),
    socket: remoteAddress ? { remoteAddress } : undefined, headers: { 'x-forwarded-for': host }
  })
  expect(access('status', host)).toBe('anonymous')
  expect(access('status', '192.168.5.82')).toBe('required')
  expect(access('status')).toBe('required')
  for (const path of ['issues', 'state', 'settings', 'projects']) expect(access(path, host)).toBe('required')
})

it('denies file previews on remote HTTP even with spoofed forwarding headers', async () => {
  const request = serve({}, '192.168.1.9')
  expect((await request('POST', 'source-preview', { path: 'file.ts' },
    { host: '192.168.1.9:3082', 'x-forwarded-for': '192.168.1.9' })).status).toBe(403)
})

it('accepts only the bound private address, exact port and matching LAN origin', async () => {
  const host = '10.2.3.4:3082'
  const call = serve({ health: {} }, '10.2.3.4')
  const probe = (headers: Headers) => call('GET', 'status', undefined, { host, ...headers })
  expect((await probe({ origin: 'http://' + host })).status).toBe(200)
  for (const headers of [{ host: 'localhost:3082' }, { host: '127.0.0.1:3082' }, { host: '10.2.3.5:3082' },
    { host: '10.2.3.4:3000' }, { origin: 'https://' + host }, { origin: 'null' }, { origin: 'http://10.2.3.5:3082' },
    { host: 'example.com:3082', 'x-forwarded-host': host }, { 'x-orchestrator-request': undefined }]) {
    expect((await probe(headers)).status).toBe(403)
  }
})

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('answers only a same-origin request from the panel on the loopback address', async () => {
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  for (const headers of [{ 'x-orchestrator-request': undefined }, { host: 'evil.example:3082' }, { host: '127.0.0.1:9999' },
    { origin: 'http://evil.example' }, { host: 'localhost:3082', origin: 'http://127.0.0.1:3082' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  expect(await post({ host: 'localhost:3082', origin: 'http://localhost:3082' })).toMatchObject({ status: 200 })
  for (const address of ['0.0.0.0', '::', '8.8.8.8', 'example.com', '127.0.0.2', '169.254.0.1', '192.168.0.999']) {
    expect(() => serve({}, address)).toThrow('loopback or a private IPv4 address')
  }
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})
