import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from './App'
import { post, useApi } from './api'
import { demoApiOrigin } from './demoConfig'
import { SessionGate } from './Session'

vi.hoisted(() => {
  vi.stubEnv('MODE', 'demo')
  vi.stubEnv('VITE_DEMO_API_ORIGIN', 'https://demo.onrender.com')
})

const id = '11111111-1111-4111-8111-111111111111'
const demoBase = 'https://demo.onrender.com/api/v1/dashboard'
const incident = {
  id, title: 'Demonstration latency', service: 'payment-service',
  severity: 'HIGH', status: 'FIRING', startedAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z', resolvedAt: null, alertCount: 1,
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function show(path: string, page = <App />) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <SessionGate>{page}</SessionGate>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

it('browses a record and its evidence using only credential-free demo GETs', async () => {
  const get = vi.fn(async (url: string, _options: RequestInit) => {
    switch (url) {
      case demoBase + '/incidents?limit=15':
        return Response.json({ items: [incident], page: 1, limit: 15, total: 1 })
      case demoBase + '/incidents/' + id:
        return Response.json(incident)
      case demoBase + '/incidents/' + id + '/demo-evidence':
        return Response.json({
          collectionStatus: 'COMPLETE',
          observations: [{ source: 'logs', summary: '<img src=x onerror=alert(1)>' }],
          assessment: 'Synthetic checkout slowdown',
          recommendations: [{ action: 'Inspect latency', rationale: 'Compare synthetic samples' }],
        })
      default:
        throw new Error('Unexpected demo API request')
    }
  })
  vi.stubGlobal('fetch', get)
  show('/incidents')
  fireEvent.click(await screen.findByRole('link', { name: incident.title }))
  fireEvent.click(await screen.findByRole('link', { name: 'Evidence' }))
  expect(await screen.findByText('Inspect latency')).toBeVisible()
  expect(screen.getByText('<img src=x onerror=alert(1)>').querySelector('img')).toBeNull()
  expect(screen.queryByRole('link', { name: 'Executions' })).toBeNull()
  expect(screen.queryByRole('link', { name: 'Remediation' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
  expect(get.mock.calls).toHaveLength(3)
  for (const [url, options] of get.mock.calls) {
    expect(url.startsWith(demoBase + '/incidents')).toBe(true)
    expect(options).toMatchObject({ credentials: 'omit', mode: 'cors', redirect: 'error' })
    expect(options.headers).toBeUndefined()
    expect(options.method ?? 'GET').toBe('GET')
  }
})

it('blocks operational routes and mutation calls before making a request', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  show('/executions/' + 'a'.repeat(64))
  expect(screen.getByText('Page unavailable', { exact: false })).toBeVisible()
  await expect(post('/login', {}, 'login')).rejects.toThrow('403')
  function UnsupportedRead() {
    const query = useApi('/session')
    return query.error ? <p>Request blocked</p> : null
  }
  show('/', <UnsupportedRead />)
  expect(await screen.findByText('Request blocked')).toBeVisible()
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  undefined, '', 'http://demo.onrender.com', 'https://localhost',
  'https://demo.onrender.com@another.example', 'https://demo.onrender.com/path',
  'https://demo.onrender.com:443', 'https://demo.onrender.com?secret=x',
  'https://demo.onrender.com\n',
])('rejects invalid demo origin %s', (value) => {
  expect(demoApiOrigin(value)).toBeNull()
})
