import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'
import type { Connect } from 'vite'

// This middleware runs only on the Node side of dev/preview. Rebuild the
// upstream request so the browser cannot supply credentials or select a host.
const dashboard: Connect.NextHandleFunction = async (req, res, next) => {
  const path = req.url ?? ''
  if (!path.startsWith('/api/')) return next()
  const { host, origin } = req.headers
  const site = req.headers['sec-fetch-site']
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'application/json')
  const fail = (status: number) => {
    res.statusCode = status
    res.end(JSON.stringify({ error: 'Dashboard request unavailable' }))
  }
  if (!host || !/^(127\.0\.0\.1|localhost):5173$/.test(host) ||
      (origin && origin !== 'http://' + host) ||
      (site && site !== 'same-origin' && site !== 'none')) return fail(403)
  if (req.method !== 'GET') return fail(405)
  if (path.length > 2048 || !/^\/api\/v1\/dashboard\/[a-zA-Z0-9/-]+(?:\?.*)?$/.test(path)) return fail(400)
  const token = process.env.DASHBOARD_TOKEN
  if (!token || !/^[\w-]{32,128}$/.test(token)) return fail(503)
  const port = process.env.DASHBOARD_API_PORT ?? '3002'
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return fail(503)
  const base = process.env.DASHBOARD_COMPOSE === 'true'
    ? 'http://incident-ingestion:3002' : 'http://127.0.0.1:' + port
  try {
    const upstream = await fetch(base + path, {
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    })
    if (!upstream.ok) return fail(upstream.status)
    res.end(JSON.stringify(await upstream.json()))
  } catch {
    fail(502)
  }
}

const local = { host: '127.0.0.1', port: 5173, strictPort: true, cors: false }
export default defineConfig({
  plugins: [react(), tailwind(), {
    name: 'local-dashboard',
    configureServer(server) { server.middlewares.use(dashboard) },
    configurePreviewServer(server) { server.middlewares.use(dashboard) },
  }],
  server: local,
  preview: local,
  test: { environment: 'jsdom', globals: true },
})
