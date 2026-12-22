import { defineConfig } from 'vitest/config'
import type { PreviewServer, ViteDevServer } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'
import { githubRepositoryUrl } from './src/showcase/githubRepositoryUrl.ts'

const local = { host: '127.0.0.1', port: 5173, strictPort: true, cors: false }

export default defineConfig(async ({ mode }) => {
  const demo = mode === 'demo'
  if (!demo && process.env.VERCEL === '1') throw new Error('Vercel requires the demo build')
  const dashboard = demo ? null : (await import('./server/proxy.ts')).dashboard
  const key = 'DEMO_GITHUB_REPOSITORY_URL'
  const rawRepository = demo ? process.env[key] : undefined
  const repository = githubRepositoryUrl(rawRepository)
  if (rawRepository && !repository) throw new Error('DEMO_GITHUB_REPOSITORY_URL must be an HTTPS GitHub repository URL')

  return {
    envPrefix: demo ? [] : 'VITE_',
    define: demo ? { ['import.meta.env.' + key]: JSON.stringify(repository ?? '') } : undefined,
    plugins: [react(), tailwind(), dashboard ? {
      name: 'local-dashboard',
      configureServer(server: ViteDevServer) { server.middlewares.use(dashboard) },
      configurePreviewServer(server: PreviewServer) { server.middlewares.use(dashboard) },
    } : {
      name: 'public-demo-csp',
      apply: 'build',
      transformIndexHtml: {
        order: 'pre',
        handler() {
          // Chart styles use inline attributes. Data reads are entirely in memory.
          const policy = [
            "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
            "font-src 'self'", "img-src 'self' data:", "connect-src 'none'",
            "base-uri 'none'", "form-action 'none'",
          ].join('; ')
          return [{
            tag: 'meta',
            attrs: { 'http-equiv': 'Content-Security-Policy', content: policy },
            injectTo: 'head-prepend',
          }]
        },
      },
    }],
    server: local,
    preview: local,
    test: { environment: 'jsdom', globals: true },
  }
})
