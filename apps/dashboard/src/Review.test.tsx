import '@testing-library/jest-dom/vitest'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { SessionGate } from './Session'
import { App } from './App'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

const id = 'a'.repeat(64)
const approvalDigest = 'b'.repeat(64)
const path = '/executions/' + id
const action = 'PROPOSE_DISABLE_SIMULATED_ERROR'
const initial = {
  id, approvalDigest, action, requestedBy: 'owner', state: 'REQUESTED', version: 1,
  policy: { version: '1' }, evidence: [], limitations: [], events: [], risk: 'MODERATE',
  faultRevision: 'original revision', target: 'payment-service', profile: 'local',
}
const signedOut = { authenticationRequired: true, user: null }
const auth = {
  authenticationRequired: true, csrfToken: 'fixture', mutationsEnabled: true, executionEnabled: true,
  user: { username: 'alice', role: 'operator' },
}

function show(responses: unknown[], route = path) {
  const client = new QueryClient()
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => {
    const response = await responses.shift()
    return response instanceof Response ? response : Response.json(response)
  })
  vi.stubGlobal('fetch', fetch)
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[route]}>
        <SessionGate><App /></SessionGate>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { fetch, client }
}

it('gates reads on login, sends CSRF on logout and clears records', async () => {
  const { fetch, client } = show([signedOut, auth, initial, signedOut])
  fireEvent.change(await screen.findByLabelText('Username'), { target: { value: 'alice' } })
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'fixture' } })
  expect(fetch).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByText('Sign in'))
  await screen.findByText(initial.faultRevision)
  expect(fetch.mock.calls[1][1].headers).toMatchObject({ 'X-Dashboard-CSRF': 'login' })
  fireEvent.click(screen.getByText('Sign out'))
  await screen.findByText('Sign in')
  expect(fetch.mock.calls[3][1].headers).toMatchObject({ 'X-Dashboard-CSRF': 'fixture' })
  expect(client.getQueryData(['dashboard', path])).toBeUndefined()
  expect(screen.queryByText(initial.faultRevision)).toBeNull()
})

it('returns to login on expired session without showing cached data', async () => {
  show([auth, initial, new Response(null, { status: 401 })])
  await screen.findByText(initial.faultRevision)
  fireEvent.click(screen.getByLabelText('Refresh'))
  await screen.findByText('Sign in')
  expect(screen.queryByText(initial.faultRevision)).toBeNull()
})

it('clears records and rechecks access on account changes in another tab', async () => {
  const { fetch, client } = show([auth, initial, signedOut])
  await screen.findByText(initial.faultRevision)
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: 'dashboard-session-change' }))
  })
  await screen.findByText('Sign in')
  expect(fetch.mock.calls[2][0]).toBe('/api/v1/dashboard/session')
  expect(client.getQueryData(['dashboard', path])).toBeUndefined()
})

it('retrieves sanitized observations from the exact bound report', async () => {
  const { fetch } = show([auth, {
    ...initial, incidentId: 'incident', rootCauseAnalysisId: 'original-report',
    evidence: [{ source: 'logs', pointer: 'pointer', rcaEvidenceId: 'E1' }],
  }, { status: 'RESOLVED', observations: [{ source: 'logs', ref: 'pointer', summary: 'Payment failure' }] }])
  fireEvent.click(await screen.findByText('Evidence E1', {}, { timeout: 4000 }))
  await screen.findByText('Payment failure')
  expect(fetch.mock.calls[2][0]).toBe('/api/v1/dashboard/incidents/incident/reports/original-report/citations/E1')
})

it('preserves legacy read-only access when authentication is unconfigured', async () => {
  show([{ ...signedOut, authenticationRequired: false }, { items: [], total: 0 }], '/plans')
  await screen.findByText('No records found')
  expect(screen.getByText('Read-only access')).toBeVisible()
  expect(screen.queryByText('Sign in')).toBeNull()
})

it.each(['BLOCKED', 'REJECTED', 'EXPIRED', 'APPROVED'])('does not execute %s after expiry', async (state) => {
  show([auth, { ...initial, state, approvalExpired: true }])
  await screen.findByText(initial.faultRevision)
  expect(screen.queryByText('Execute')).toBeNull()
  expect(screen.queryByText('Reconcile')).toBeNull()
})

it.each([
  ['viewer', 'alice', true], ['approver', 'owner', true], ['approver', 'alice', false],
] as const)('hides approval for %s %s with mutations %s', async (role, username, mutationsEnabled) => {
  show([{ ...auth, user: { username, role }, mutationsEnabled }, initial])
  await screen.findByText(initial.faultRevision)
  expect(screen.queryByText('Approve')).toBeNull()
})

it.each(['Approve', 'Reject'])('binds %s to the reviewed version and refreshes without execution', async (command) => {
  const state = command === 'Approve' ? 'APPROVED' : 'REJECTED'
  const { fetch } = show([
    { ...auth, user: { username: 'alice', role: 'approver' } },
    initial, { id, state }, { ...initial, state, version: 2 },
  ])
  fireEvent.click(await screen.findByText(command))
  await screen.findByText(state.toLowerCase())
  expect(fetch.mock.calls[2][0]).toBe('/api/v1/dashboard' + path + '/' + command.toLowerCase())
  expect(JSON.parse(String(fetch.mock.calls[2][1].body))).toEqual({ approvalDigest, version: 1 })
  expect(fetch).toHaveBeenCalledTimes(4)
  expect(screen.queryByText('Execute')).toBeNull()
})

it('requires confirmation, refreshes uncertain dispatch without retry and reconciles', async () => {
  const { fetch } = show([
    auth, { ...initial, state: 'APPROVED' }, new Response(null, { status: 502 }),
    { ...initial, state: 'UNCERTAIN', version: 2 }, { id, state: 'APPLIED' },
    { ...initial, state: 'APPLIED', version: 3, recovery: { status: 'PENDING_WINDOW' } },
  ])
  fireEvent.click(await screen.findByText('Execute'))
  expect(fetch).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByText('Confirm execution'))
  await screen.findByText('uncertain')
  expect(JSON.parse(String(fetch.mock.calls[2][1].body))).toEqual({ approvalDigest, version: 1, confirm: true })
  expect(fetch).toHaveBeenCalledTimes(4)
  fireEvent.click(screen.getByText('Reconcile'))
  await screen.findByText('PENDING_WINDOW')
  expect(fetch.mock.calls[4][0]).toBe('/api/v1/dashboard' + path + '/reconcile')
})

it('shows a safe revision conflict and reloads the request without posting again', async () => {
  const { fetch } = show([
    { ...auth, user: { username: 'alice', role: 'approver' } }, initial,
    Response.json({ code: 'FAULT_REVISION_CONFLICT', error: 'private detail' }, { status: 409 }), initial,
  ])
  fireEvent.click(await screen.findByText('Approve'))
  expect(await screen.findByRole('alert')).toHaveTextContent('fault revision changed')
  expect(screen.queryByText(/private detail/)).toBeNull()
  expect(fetch.mock.calls.map(([, options]) => options.method ?? 'GET')).toEqual(['GET', 'GET', 'POST', 'GET'])
})

it('requests a conditional correction once and opens the authoritative binding', async () => {
  const plans = { page: 1, total: 1, limit: 10, items: [{
    id: 'plan', limitations: [],
    recommendations: [
      { kind: 'CONDITIONAL_CORRECTION', actionType: action, expiresAt: '2026-01-01', expired: false },
      { kind: 'CONDITIONAL_CORRECTION', actionType: 'PROPOSE_DISABLE_SIMULATED_LATENCY', expiresAt: '2025-01-01', expired: true },
    ],
  }] }
  let finish!: (result: object) => void
  const pending = new Promise<object>(resolve => { finish = resolve })
  const { fetch } = show([auth, plans, pending, plans, initial], '/plans')
  const request = await screen.findByText('Request execution')
  fireEvent.click(request)
  await waitFor(() => expect(request).toBeDisabled())
  fireEvent.click(request)
  finish({ id, state: 'REQUESTED' })
  await screen.findByText(initial.faultRevision)
  expect(JSON.parse(String(fetch.mock.calls[2][1].body))).toEqual({ planId: 'plan', action })
  expect(fetch.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1)
})
