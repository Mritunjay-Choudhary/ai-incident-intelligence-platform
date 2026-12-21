// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import type { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { Connect } from 'vite'
import { dashboard } from './proxy'

const path = '/api/v1/dashboard/incidents?q=payment&sort=startedAt&order=desc&limit=15'
const token = 't'.repeat(40)

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

async function request(method = 'GET', origin = 'http://127.0.0.1:5173') {
  const req = {
    url: path, method, socket: { localPort: 5173 },
    headers: { host: '127.0.0.1:5173', origin, authorization: 'untrusted', cookie: 'private' },
  } as Connect.IncomingMessage
  const end = vi.fn()
  const res = { statusCode: 200, setHeader: vi.fn(), end } as unknown as ServerResponse
  await dashboard(req, res, vi.fn())
  expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store')
  return { status: res.statusCode, body: JSON.parse(end.mock.calls[0][0]) }
}

it.each(['', 'invalid', 'a'.repeat(129)])('rejects missing or invalid configuration before fetching', async value => {
  vi.stubEnv('DASHBOARD_TOKEN', value)
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  expect(await request()).toEqual({
    status: 503,
    body: { error: 'Dashboard request unavailable', code: 'DASHBOARD_NOT_CONFIGURED' },
  })
  expect(fetch).not.toHaveBeenCalled()
})

it('sends the search query and only the server bearer header over Compose DNS', async () => {
  vi.stubEnv('DASHBOARD_TOKEN', token)
  vi.stubEnv('DASHBOARD_COMPOSE', 'true')
  const fetch = vi.fn().mockResolvedValue(Response.json({ total: 1 }))
  vi.stubGlobal('fetch', fetch)
  expect(await request()).toEqual({ status: 200, body: { total: 1 } })
  expect(fetch).toHaveBeenCalledWith('http://incident-ingestion:3002' + path, {
    headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: expect.any(AbortSignal),
  })
})

it('rejects cross-origin access and writes and sanitizes a mismatched token failure', async () => {
  vi.stubEnv('DASHBOARD_TOKEN', token)
  const fetch = vi.fn().mockResolvedValue(new Response('private detail', { status: 403 }))
  vi.stubGlobal('fetch', fetch)
  expect((await request('POST')).status).toBe(405)
  expect((await request('GET', 'http://other.invalid')).status).toBe(403)
  expect(fetch).not.toHaveBeenCalled()
  expect(await request()).toEqual({ status: 403, body: { error: 'Dashboard request unavailable' } })
})

const csrf = 'c'.repeat(64)
const cookie = 'dashboard_session=' + 'a'.repeat(64)

async function post(route: string, extra = {}, body = '{}') {
  const req = Object.assign(Readable.from([Buffer.from(body)]), {
    method: 'POST', url: '/api/v1/dashboard/' + route, socket: { localPort: 5173 },
    headers: {
      host: 'localhost:5173', origin: 'http://localhost:5173', 'sec-fetch-site': 'same-origin',
      'content-type': 'application/json', 'x-dashboard-csrf': csrf, 'x-operator': 'untrusted',
      authorization: 'untrusted', cookie: 'private=omit; ' + cookie, ...extra,
    },
  }) as unknown as Connect.IncomingMessage
  const end = vi.fn()
  const res = { statusCode: 200, setHeader: vi.fn(), end } as unknown as ServerResponse
  await dashboard(req, res, vi.fn())
  return { res, data: JSON.parse(end.mock.calls[0][0]) }
}

it('requires exact origin, path, fetch site, JSON and bounded CSRF and body before forwarding', async () => {
  vi.stubEnv('DASHBOARD_TOKEN', token)
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  for (const headers of [{ origin: undefined }, { origin: 'http://localhost:5001' }, { 'sec-fetch-site': 'cross-site' },
    { host: 'other:5173' }, { 'x-dashboard-csrf': 'short' }]) {
    expect((await post('executions', headers)).res.statusCode).toBe(403)
  }
  expect((await post('executions', { 'content-type': 'text/plain' })).res.statusCode).toBe(400)
  expect((await post('executions', {}, 'x'.repeat(2049))).res.statusCode).toBe(400)
  for (const route of ['executions?operator=me', 'executions/../../alerts', 'login/extra', 'incidents']) {
    expect((await post(route)).res.statusCode).toBe(405)
  }
  expect(fetch).not.toHaveBeenCalled()
})

it('forwards only the session cookie, CSRF and server authorization and never retries a failed dispatch', async () => {
  vi.stubEnv('DASHBOARD_TOKEN', token)
  const fetch = vi.fn().mockResolvedValue(Response.json({ error: 'private', code: 'STALE_REVIEW' }, { status: 409 }))
  vi.stubGlobal('fetch', fetch)
  const result = await post('executions/' + 'f'.repeat(64) + '/execute')
  expect(result.data).toEqual({ error: 'Dashboard request unavailable', code: 'STALE_REVIEW' })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'POST', redirect: 'error', body: '{}' })
  expect(fetch.mock.calls[0][1].headers).toEqual({
    Authorization: 'Bearer ' + token, Cookie: cookie, 'X-Dashboard-CSRF': csrf, 'Content-Type': 'application/json',
  })
})

it('relays session rotation on login', async () => {
  vi.stubEnv('DASHBOARD_TOKEN', token)
  const value = cookie + '; Secure; HttpOnly; SameSite=Strict; Path=/api/v1/dashboard'
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({}, { headers: { 'Set-Cookie': value } })))
  const { res } = await post('login', { 'x-dashboard-csrf': 'login' })
  expect(res.setHeader).toHaveBeenCalledWith('Set-Cookie', value)
})

it('rejects an upstream cookie outside the configured session scope', async () => {
  vi.stubEnv('DASHBOARD_TOKEN', token)
  const value = cookie + '; Secure; HttpOnly; SameSite=Strict; Path=/api/v1/dashboard; Domain=localhost'
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({}, { headers: { 'Set-Cookie': value } })))
  const { res } = await post('login', { 'x-dashboard-csrf': 'login' })
  expect(res.statusCode).toBe(502)
  expect(res.setHeader).not.toHaveBeenCalledWith('Set-Cookie', expect.anything())
})

it('bounds streamed upstream responses without echoing their content', async () => {
  vi.stubEnv('DASHBOARD_TOKEN', token)
  const data = JSON.stringify({ content: 'x'.repeat(2 * 1024 * 1024) })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(data)))
  expect(await request()).toEqual({ status: 502, body: { error: 'Dashboard request unavailable' } })
})
