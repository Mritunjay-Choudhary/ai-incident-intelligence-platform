import type { Connect } from 'vite'

const postRoute = /^\/api\/v1\/dashboard\/(?:login|logout|executions(?:\/[a-f0-9]{64}\/(?:approve|reject|execute|reconcile))?)$/
const maxResponseBytes = 2 * 1024 * 1024

async function readBody(req: Connect.IncomingMessage) {
  const parts: Buffer[] = []
  let size = 0
  for await (const part of req) {
    size += part.length
    if (size > 2048) return null
    parts.push(part)
  }
  return Buffer.concat(parts).toString('utf8')
}

async function readJson(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Missing dashboard response')
  const parts: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxResponseBytes) throw new Error('Dashboard response too large')
      parts.push(value)
    }
    return JSON.parse(Buffer.concat(parts, size).toString('utf8'))
  } finally {
    await reader.cancel().catch(() => {})
  }
}

// This middleware runs only on the Node side of dev/preview. Rebuild the
// upstream request so the browser cannot supply credentials or select a host.
export const dashboard: Connect.NextHandleFunction = async (req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  const path = req.url ?? ''
  if (!path.startsWith('/api/')) return next()
  const { host, origin } = req.headers
  const site = req.headers['sec-fetch-site']
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  const fail = (status: number, code?: string) => {
    res.statusCode = status
    res.end(JSON.stringify({ error: 'Dashboard request unavailable', code }))
  }
  const localPort = req.socket.localPort
  if (!host || !['127.0.0.1:' + localPort, 'localhost:' + localPort].includes(host) ||
      (origin && origin !== 'http://' + host) ||
      (site && site !== 'same-origin' && site !== 'none')) return fail(403)
  const post = req.method === 'POST' && postRoute.test(path)
  if (req.method !== 'GET' && !post) return fail(405)
  if (path.length > 2048 || !/^\/api\/v1\/dashboard\/[a-zA-Z0-9/-]+(?:\?.*)?$/.test(path)) return fail(400)
  const token = process.env.DASHBOARD_TOKEN
  if (!token || !/^[\w-]{32,128}$/.test(token)) return fail(503, 'DASHBOARD_NOT_CONFIGURED')
  const port = process.env.DASHBOARD_API_PORT ?? '3002'
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return fail(503, 'DASHBOARD_NOT_CONFIGURED')
  const base = process.env.DASHBOARD_COMPOSE === 'true'
    ? 'http://incident-ingestion:3002' : 'http://127.0.0.1:' + port
  try {
    const headers: Record<string, string> = { Authorization: 'Bearer ' + token }
    const cookies = req.headers.cookie?.split(';').map(c => c.trim()).filter(c => c.startsWith('dashboard_session='))
    if (cookies?.length === 1 && /^dashboard_session=[a-f0-9]{64}$/.test(cookies[0])) headers.Cookie = cookies[0]
    const options: RequestInit = { headers, redirect: 'error', signal: AbortSignal.timeout(15000) }
    if (post) {
      const csrf = req.headers['x-dashboard-csrf']
      if (!origin || typeof csrf !== 'string' || !/^(?:login|[a-f0-9]{64})$/.test(csrf)) return fail(403)
      if (req.headers['content-type'] !== 'application/json' || req.headers['content-encoding'] ||
          Number(req.headers['content-length']) > 2048) return fail(400)
      const body = await readBody(req)
      if (!body) return fail(400)
      headers['X-Dashboard-CSRF'] = csrf
      headers['Content-Type'] = 'application/json'
      options.method = 'POST'
      options.body = body
    }
    const upstream = await fetch(base + path, options)
    if (!upstream.ok) {
      const { code } = await readJson(upstream).catch(() => ({})) ?? {}
      return fail(upstream.status, typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,63}$/.test(code) ? code : undefined)
    }
    const data = await readJson(upstream)
    if (post && (path.endsWith('/login') || path.endsWith('/logout'))) {
      const [cookie, ...extra] = upstream.headers.getSetCookie()
      const session = path.endsWith('/logout') ? /^dashboard_session=;/ : /^dashboard_session=[a-f0-9]{64};/
      const attributes = cookie?.split(';').slice(1).map(value => value.trim().toLowerCase()) ?? []
      if (extra.length || !cookie || !session.test(cookie) ||
          !['httponly', 'secure', 'samesite=strict', 'path=/api/v1/dashboard'].every(flag => attributes.includes(flag)) ||
          attributes.some(value => !/^(?:httponly|secure|samesite=strict|path=\/api\/v1\/dashboard|max-age=\d+|expires=[\w ,:-]+)$/.test(value))) {
        return fail(502)
      }
      res.setHeader('Set-Cookie', cookie)
    }
    res.end(JSON.stringify(data))
  } catch {
    fail(502)
  }
}
