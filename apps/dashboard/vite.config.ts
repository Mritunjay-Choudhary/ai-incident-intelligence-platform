import { defineConfig } from 'vitest/config'
import { loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'
import { dashboard } from './server/proxy.ts'
import { demoApiOrigin } from './src/demoConfig.ts'

const local = { host: '127.0.0.1', port: 5173, strictPort: true, cors: false }
export default defineConfig(({ mode }) => {
  const demo = mode === 'demo'
  if (!demo && process.env.VERCEL === '1') throw new Error('Vercel requires the demo build')
  const origin = demo
    ? demoApiOrigin(loadEnv(mode, process.cwd(), 'VITE_DEMO_API_ORIGIN').VITE_DEMO_API_ORIGIN)
    : null
  if (demo && !origin) throw new Error('VITE_DEMO_API_ORIGIN must be an exact HTTPS Render service origin')

  return {
    // Only the validated public origin is available to the demo client.
    envPrefix: demo ? [] : 'VITE_',
    define: origin ? { 'import.meta.env.VITE_DEMO_API_ORIGIN': JSON.stringify(origin) } : undefined,
    plugins: [react(), tailwind(), origin ? {
      name: 'public-demo-csp',
      transformIndexHtml: {
        order: 'pre',
        handler() {
          // Charts use inline style attributes. Scripts and data access still have fixed origins.
          const policy = [
            "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
            "font-src 'self'", "img-src 'self' data:", `connect-src ${origin}`,
            "base-uri 'none'", "form-action 'none'",
          ].join('; ')
          return [{
            tag: 'meta',
            attrs: { 'http-equiv': 'Content-Security-Policy', content: policy },
            injectTo: 'head-prepend',
          }]
        },
      },
    } : {
      name: 'local-dashboard',
      configureServer(server) { server.middlewares.use(dashboard) },
      configurePreviewServer(server) { server.middlewares.use(dashboard) },
    }],
    server: local,
    preview: local,
    test: { environment: 'jsdom', globals: true },
  }
})
