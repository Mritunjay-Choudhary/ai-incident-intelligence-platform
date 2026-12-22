import { useQuery } from '@tanstack/react-query'
import { configurationCode, connectedPost, connectedReader } from './connectedData'
import { demoReader } from './demo/reader'

export const demoMode = import.meta.env.MODE === 'demo'
const reader = demoMode ? demoReader : connectedReader

export async function post<T>(path: string, body: object, csrf: string): Promise<T> {
  if (import.meta.env.MODE === 'demo') throw new Error('403')
  return connectedPost<T>(path, body, csrf)
}

export function requestError(error: Error | null, fallback: string) {
  if (demoMode) {
    if (error?.message === '404') return 'Record not found.'
    if (error?.message === '400') return 'Invalid filters. Clear the filters and try again.'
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
    networkMode: demoMode ? 'always' : 'online',
    refetchOnWindowFocus: false,
    refetchInterval: poll && !demoMode ? 60_000 : false,
    queryFn: ({ signal }) => reader.read(path, signal) as Promise<T>,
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
