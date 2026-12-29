import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { App } from './App'
import { post } from './api'
import { SessionGate } from './Session'
import { featuredIncidents } from './demo/data'
import { demoReader } from './demo/reader'
import { githubRepositoryUrl } from './showcase/githubRepositoryUrl'

vi.hoisted(() => {
  vi.stubEnv('MODE', 'demo')
  vi.stubEnv('DEMO_GITHUB_REPOSITORY_URL', '')
})

const [errorCase, latencyCase, partialCase] = featuredIncidents
const read = (path: string) => demoReader.read(path, new AbortController().signal)
const fetchMock = vi.fn(() => { throw new Error('Unexpected network request') })

beforeEach(() => {
  onlineManager.setOnline(false)
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 212))
})

afterEach(() => {
  cleanup()
  onlineManager.setOnline(true)
  expect(fetchMock).not.toHaveBeenCalled()
  fetchMock.mockClear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function show(path: string) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <SessionGate><App /></SessionGate>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

it('opens the demo showcase and preserves the dashboard and shared theme', async () => {
  show('/')
  expect(await screen.findByRole('heading', { level: 1, name: /From alert to verified recovery/ }, { timeout: 4000 })).toBeVisible()
  expect(screen.queryByRole('link', { name: 'GitHub' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Switch to dark mode' }))
  expect(document.documentElement).toHaveClass('dark')
  fireEvent.click(screen.getAllByRole('link', { name: 'Open dashboard' })[0])
  expect(await screen.findByRole('heading', { name: 'Incident overview' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Switch to light mode' }))
  expect(document.documentElement).not.toHaveClass('dark')
})

it('restricts the optional source link to a plain HTTPS GitHub repository', () => {
  expect(githubRepositoryUrl('https://github.com/example/signal-showcase-example/')).toBe('https://github.com/example/signal-showcase-example')
  for (const value of [undefined, '', 'javascript:void(0)', 'http://github.com/example/repo',
    'https://github.com.evil.invalid/example/repo', 'https://name:secret@github.com/example/repo',
    'https://github.com:443/example/repo', 'https://github.com/example/..',
    'https://github.com/example/repo?secret=test', 'https://github.com/example/repo#private',
    'https://github.com/example/repo\n', 'https://github.com/example/%2E%2E',
  ]) expect(githubRepositoryUrl(value)).toBeUndefined()
})

it('traces similar history to current citations and a separate source offline', async () => {
  show('/memory')
  expect(await screen.findByText('3 records')).toBeVisible()
  fireEvent.click(screen.getByRole('link', { name: 'Similar match' }))
  expect(await screen.findByText(/Assisted RCA ·/)).toBeVisible()
  expect(screen.getByText('0.960')).toBeVisible()
  expect(screen.getByText(/Reuse denied/)).toBeVisible()
  fireEvent.click(screen.getByRole('link', { name: 'Review current citations' }))
  expect(await screen.findByText('Memory-assisted RCA')).toBeVisible()
  fireEvent.click(screen.getByRole('link', { name: 'Historical source' }))
  expect(await screen.findByText(/1 record matching/)).toBeVisible()
  expect(screen.getByText('Payment p95 latency')).toBeVisible()
})

it('paginates and searches incident records while offline', async () => {
  show('/incidents')
  expect(await screen.findByRole('link', { name: 'Checkout HTTP 500 errors' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  expect(await screen.findByRole('link', { name: 'Early payment error exercise (illustrative)' })).toBeVisible()
  fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'authorization' } })
  fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'RESOLVED' } })
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  expect(await screen.findByRole('link', { name: 'Slow payment authorization' })).toBeVisible()
  expect(screen.queryByRole('link', { name: 'Early payment error exercise (illustrative)' })).toBeNull()
  expect(screen.queryByRole('link', { name: 'Checkout HTTP 500 errors' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
})

it('navigates from mocked RCA to a source citation, logs and response history', async () => {
  show('/incidents/' + errorCase.id + '/analysis')
  expect(await screen.findByText('Mocked RCA', { exact: true }, { timeout: 9000 })).toBeVisible()
  fireEvent.click(await screen.findByText('Evidence trace-1'))
  expect(await screen.findByText(/A payment trace recorded HTTP 500/)).toBeVisible()
  fireEvent.click(screen.getByRole('link', { name: 'Logs' }))
  expect(await screen.findByText(/378 sandbox payment error logs/)).toBeVisible()
  fireEvent.change(screen.getByLabelText('Log severity'), { target: { value: 'INFO' } })
  expect(await screen.findByText('No matching observations.')).toBeVisible()
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Incident sections' })).getByRole('link', { name: 'Remediation' }))
  expect(await screen.findByText('PROPOSE_DISABLE_SIMULATED_ERROR')).toBeVisible()
}, 15000)

it('shows preserved signals and a recorded pipeline retry', async () => {
  show('/incidents/' + partialCase.id + '/analysis')
  expect(await screen.findByText('Retrying')).toBeVisible()
  expect(screen.getByText('Partial evidence')).toBeVisible()
  await screen.findByText('Log source unavailable. Successful metrics and traces retained.')
  fireEvent.click(screen.getByRole('link', { name: 'Logs' }))
  expect(await screen.findByText('Collection failed for this source.')).toBeVisible()
  fireEvent.click(screen.getByRole('link', { name: 'Traces' }))
  expect(await screen.findByText(/demo-trace-3/)).toBeVisible()
})

it('replays approval, execution and recovery independently of filtered test audit records', async () => {
  show('/executions')
  const replay = screen.getByRole('region', { name: 'Simulated remediation replay' })
  for (const action of ['request', 'approval', 'execution', 'recovery check']) {
    fireEvent.click(within(replay).getByRole('button', { name: 'Simulate ' + action }))
  }
  expect(within(replay).getByText('Replay complete')).toBeVisible()
  fireEvent.click(within(replay).getByRole('button', { name: 'Reset replay' }))
  expect(within(replay).queryByText('APPROVED')).toBeNull()
  const history = (await screen.findByRole('link', { name: 'Slow payment authorization' })).closest('article')!
  expect(within(history).getByText('SYMPTOM_BELOW_THRESHOLD')).toBeVisible()
  fireEvent.click(within(history).getByRole('link', { name: 'View execution audit' }))
  expect(await screen.findByText('uncertain')).toBeVisible()
  expect(screen.getByText('approved')).toBeVisible()
  expect(screen.queryByRole('link', { name: 'Checkout HTTP 500 errors' })).toBeNull()
})

it('returns stable local reads with incident scoping and rejects private operations', async () => {
  const before = await read('/overview')
  expect(before).toMatchObject({ total: 16, activity: expect.arrayContaining([{ date: '2026-01-14', started: 1, resolved: 1 }]) })
  expect(await read('/overview')).toEqual(before)
  expect(await read('/incidents?q=payment-service&severity=HIGH&sort=severity&order=desc&limit=1')).toMatchObject({
    items: [{ id: expect.any(String), severity: 'HIGH' }], limit: 1,
  })
  await expect(read('/incidents/' + latencyCase.id + '/reports/demo-report-1')).rejects.toThrow('404')
  await expect(read('/session')).rejects.toThrow('404')
  await expect(post('/login', {}, '')).rejects.toThrow('403')
  show('/executions/' + 'a'.repeat(64))
  expect(screen.getByText(/Page unavailable/)).toBeVisible()
})
