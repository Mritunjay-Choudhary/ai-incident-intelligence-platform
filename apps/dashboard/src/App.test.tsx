import '@testing-library/jest-dom/vitest'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { App } from './App'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.clear()
})

it('keeps exact searches separate from completed bypasses on connected memory reads', async () => {
  const get = show('/memory', {
    page: 1, total: 0, limit: 8, items: [],
    stats: { active: 0, invalidated: 0, exact: 7, similar: 4, none: 2, avoided: 3 },
  })
  expect(await screen.findByText('No verified recoveries on this page')).toBeVisible()
  expect(screen.getByText('LLM calls avoided').parentElement).toHaveTextContent('3')
  expect(screen.getByText('Retrieval outcomes · 13 searches')).toBeVisible()
  expect(get.mock.calls[0][0]).toBe('/api/v1/dashboard/memory?page=1&limit=8')
})

it('polls active incident views once per minute and stops after unmount', async () => {
  vi.useFakeTimers()
  const records = { items: [], page: 1, limit: 15, total: 0 }
  const get = show('/incidents', records, records)
  await act(() => vi.advanceTimersByTimeAsync(59_999))
  expect(get).toHaveBeenCalledTimes(1)
  await act(() => vi.advanceTimersByTimeAsync(1))
  expect(get).toHaveBeenCalledTimes(2)
  cleanup()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(get).toHaveBeenCalledTimes(2)
})

const incident = {
  id: '01234567-89ab-cdef-0123-456789abcdef',
  title: 'Payment failures',
  service: 'payment-service',
  status: 'OPEN',
  severity: 'HIGH',
  startedAt: '2026-02-01T12:00:00Z',
  updatedAt: '2026-02-02T12:00:00Z',
  resolvedAt: null,
  alertCount: 1,
}

function show(path: string, ...responses: unknown[]) {
  const client = new QueryClient()
  const get = vi.fn(async (_path: string) => {
    const body = responses.shift()
    return body instanceof Response ? body : Response.json(body)
  })
  vi.stubGlobal('fetch', get)
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return get
}

it('loads persisted overview, drills into linked alerts and fetches only the selected section', async () => {
  const get = show(
    '/',
    { total: 47, active: 19, criticalActive: 0, resolved: 28, activity: [], recent: [incident] },
    incident,
    {
      items: [
        {
          id: 'a',
          alertName: 'ErrorRatio',
          currentStatus: 'FIRING',
          startsAt: incident.startedAt,
          endsAt: null,
        },
      ],
      total: 1,
      page: 1,
      limit: 20,
    },
  )
  expect(await screen.findByText('47')).toBeVisible()
  fireEvent.click(screen.getByText(incident.title))
  fireEvent.click(await screen.findByRole('link', { name: 'Alerts' }))
  expect(await screen.findByText('ErrorRatio')).toBeVisible()
  expect(get.mock.calls.map(([url]) => url)).toEqual([
    '/api/v1/dashboard/overview',
    '/api/v1/dashboard/incidents/' + incident.id,
    '/api/v1/dashboard/incidents/' + incident.id + '/alerts?limit=20&page=1',
  ])
})

it('preserves filters across pages, applies changes only on submit and resets pagination', async () => {
  const records = { items: [incident], page: 1, limit: 15, total: 16 }
  const get = show(
    '/incidents?status=OPEN',
    records,
    { ...records, page: 2 },
    { ...records, total: 0, items: [] },
  )
  fireEvent.click(await screen.findByLabelText('Next page'))
  await screen.findByText('Page 2')
  fireEvent.change(screen.getByPlaceholderText('Incident title'), {
    target: { value: 'saved & archived' },
  })
  expect(get).toHaveBeenCalledTimes(2)
  expect(get.mock.calls[1][0]).toContain('status=OPEN&page=2')
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  await screen.findByText('No incidents found')
  expect(get.mock.calls[2][0]).toContain('q=saved+%26+archived')
  expect(get.mock.calls[2][0]).not.toContain('page=')
})

it('explains a misconfigured proxy on submitted search and retries the same filters', async () => {
  const records = { items: [incident], page: 1, limit: 15, total: 1 }
  const failure = Response.json(
    { code: 'DASHBOARD_NOT_CONFIGURED', error: 'private failure' },
    { status: 503 },
  )
  const get = show('/incidents', records, failure, records)
  await screen.findByText(incident.title)
  fireEvent.change(screen.getByPlaceholderText('Incident title'), { target: { value: 'payment' } })
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  const alert = await screen.findByRole('alert')
  expect(alert).toHaveTextContent('recreate the dashboard and incident-ingestion services')
  expect(alert).not.toHaveTextContent('private failure')
  expect(get.mock.calls[1][0]).toContain('q=payment')
  fireEvent.click(screen.getByText('Retry'))
  await screen.findByText(incident.title)
  expect(get.mock.calls[2][0]).toBe(get.mock.calls[1][0])
})

it.each([
  [403, 'Access denied'],
  [502, 'Cannot reach the incident API'],
  [503, 'Dashboard temporarily unavailable'],
] as const)('keeps HTTP %i diagnostics distinct and private', async (status, message) => {
  show('/', new Response('private failure', { status }))
  const alert = await screen.findByRole('alert')
  expect(alert).toHaveTextContent(message)
  expect(alert).not.toHaveTextContent('private failure')
})

it('retains data with a visible error on refresh and permits manual retry', async () => {
  const records = { items: [incident], page: 1, limit: 15, total: 1 }
  const get = show('/incidents', records, new Response('private failure', { status: 500 }), records)
  await screen.findByText(incident.title)
  fireEvent.click(screen.getByLabelText('Refresh'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Showing cached data')
  expect(screen.queryByText('private failure')).toBeNull()
  expect(screen.getByText(incident.title)).toBeVisible()
  fireEvent.click(screen.getByText('Retry'))
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  expect(get).toHaveBeenCalledTimes(3)
})

it('shows historical plan versions without execution controls', async () => {
  const items = ['1.0', '2.0'].map((engineVersion) => ({
    id: engineVersion,
    engineVersion,
    incidentTitle: incident.title,
    incidentId: incident.id,
    policyVersion: 'p1',
    catalogVersion: 'c1',
    rootCauseAnalysisId: 'rca-1',
    createdAt: incident.startedAt,
    recommendations: [],
    limitations: [],
  }))
  show('/plans', { items, total: 2, limit: 10, page: 1 })
  expect(await screen.findByText('1.0 / p1 / c1')).toBeVisible()
  expect(screen.getByText('2.0 / p1 / c1')).toBeVisible()
  expect(screen.queryByRole('button', { name: /execute|approve|reject/i })).toBeNull()
})

it('links execution history to the corresponding audit trail', async () => {
  const base = {
    incidentTitle: incident.title,
    incidentId: incident.id,
    action: 'RESET',
    id: 'a'.repeat(64),
  }
  const get = show(
    '/executions',
    { items: [{ ...base, planId: 'plan-1', state: 'UNCERTAIN' }], total: 1, page: 1, limit: 10 },
    {
      items: [{ ...base, id: '1', executionId: base.id, at: incident.startedAt, type: 'DISPATCHED' }],
      total: 1,
      page: 1,
      limit: 10,
    },
  )
  fireEvent.click(await screen.findByText('View execution audit'))
  await screen.findByText('dispatched')
  expect(get.mock.calls[1][0]).toContain('/audit?page=1&limit=10&executionId=' + base.id)
})
