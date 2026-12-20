/** Bound remote responses. Never forward credentials through redirects or expose upstream error bodies. */
import { CliError } from '../infra/commands.ts'

/** Retry window supplied by an instance. */
export class RateLimit extends CliError {
  constructor(service: string, readonly until: number) { super(service + ' rate limit', 429) }
}

export async function issueJson(service: 'Jira' | 'GitLab', url: string, signal: AbortSignal,
  headers: Record<string, string>, search?: object) {
  const request = AbortSignal.any([signal, AbortSignal.timeout(20000)])
  try {
    if (service === 'GitLab' && search) throw new CliError('Only GitLab GET requests are allowed', 400)
    const result = await fetch(url, {
      signal: request, redirect: 'error', cache: 'no-store', method: search ? 'POST' : 'GET',
      headers: { Accept: 'application/json', ...headers,
        ...search && { 'Content-Type': 'application/json' } },
      body: search ? JSON.stringify(search) : undefined,
    })
    if (!result.ok) {
      await result.body?.cancel()
      if (result.status === 429) {
        const value = result.headers.get('retry-after') ?? ''
        const until = /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value)
        throw new RateLimit(service, Number.isFinite(until) ? until : 0)
      }
      const message = result.status === 401 || result.status === 403 ? 'Check the ' + service + ' token and permissions' :
        result.status === 400 ? service === 'Jira' ? 'Invalid Jira query. Check JQL and field names' : 'Invalid GitLab query' :
          result.status === 404 ? service + ' resource not found or inaccessible' : service + ' request failed'
      throw new CliError(message + ' (HTTP ' + result.status + ')', result.status)
    }
    if (!result.body) throw new SyntaxError()
    const reader = result.body.getReader(), chunks: Uint8Array[] = []
    let bytes = 0
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      if ((bytes += chunk.value.byteLength) > 16 * 1024 * 1024) { await reader.cancel(); throw new SyntaxError() }
      chunks.push(chunk.value)
    }
    return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown, headers: result.headers }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof CliError) throw error
    if (error instanceof SyntaxError) throw new CliError('Invalid ' + service + ' response. Check the site URL and SSO configuration.', 422)
    throw new CliError('Cannot reach ' + service + '. Check the HTTPS address, TLS certificate and network.')
  }
}
