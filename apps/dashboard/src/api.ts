import { useQuery } from '@tanstack/react-query'
import { demoApiOrigin } from './demoConfig'

const configurationCode = 'DASHBOARD_NOT_CONFIGURED'
const base = '/api/v1/dashboard'
export const demoMode = import.meta.env.MODE === 'demo'
const demoOrigin = demoMode ? demoApiOrigin(import.meta.env.VITE_DEMO_API_ORIGIN) : null
const demoRead = /^\/(?:overview|incidents(?:\?[^#]*|\/[a-f0-9-]{36}(?:\/(?:demo-evidence|(?:alerts|timeline)(?:\?[^#]*)?))?)?)$/

export async function post<T>(path: string, body: object, csrf: string): Promise<T> {
  if (demoMode) throw new Error('403')
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Dashboard-CSRF': csrf },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25_000),
    redirect: 'error',
  })
  if (!response.ok) {
    if (response.status === 401 && path !== '/login') window.dispatchEvent(new Event('session-ended'))
    if (response.status === 409) {
      const body = await response.json().catch(() => null)
      if (typeof body?.code === 'string' && /^[A-Z_]{1,64}$/.test(body.code)) {
        throw new Error('409', { cause: body.code })
      }
    }
    throw new Error(String(response.status))
  }
  return response.json()
}

export function requestError(error: Error | null, fallback: string) {
  if (demoMode) {
    if (error?.message === '404') return 'Record not found.'
    if (error?.message === '429') return 'Too many requests. Try again in a moment.'
    return fallback
  }
  switch (error?.message) {
    case configurationCode:
      return 'Dashboard configuration is missing or invalid. Check the server settings and recreate the dashboard and incident-ingestion services.'
    case '401':
    case '403':
      return 'Access denied. Check that both services use the same dashboard token.'
    case '502':
      return 'Cannot reach the incident API. Check the incident-ingestion service and retry.'
    case '503':
      return 'Dashboard temporarily unavailable. Retry in a moment.'
    case '404':
      return 'Record not found.'
    default:
      return fallback
  }
}

export function useApi<T>(path: string, enabled = true, poll = false) {
  return useQuery<T>({
    queryKey: ['dashboard', path],
    enabled,
    staleTime: path.startsWith('/plans?') ? 60_000 : 20_000,
    gcTime: 180_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: poll && !demoMode ? 60_000 : false,
    queryFn: async ({ signal }) => {
      if (demoMode && (!demoOrigin || path.length > 1900 || !demoRead.test(path))) throw new Error('403')
      const response = await fetch((demoOrigin ?? '') + base + path, {
        ...(demoMode ? { credentials: 'omit', mode: 'cors' } as const : {}),
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        redirect: 'error',
      })
      // Only accept the proxy's known configuration code. Never display server error text.
      if (!demoMode && response.status === 503) {
        const body = await response.json().catch(() => null)
        if (body?.code === configurationCode) throw new Error(configurationCode)
      }
      if (!demoMode && response.status === 401) window.dispatchEvent(new Event('session-ended'))
      if (!response.ok) throw new Error(String(response.status))
      return response.json()
    },
  })
}

export interface Page<T> {
  items: T[]
  page: number
  total: number
  limit: number
}

export interface Incident {
  id: string
  title: string
  service: string
  severity: string
  status: string
  startedAt: string
  updatedAt: string
  resolvedAt: string | null
  alertCount: number
}
