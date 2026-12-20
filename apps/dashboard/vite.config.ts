import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'
import { dashboard } from './server/proxy.ts'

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
