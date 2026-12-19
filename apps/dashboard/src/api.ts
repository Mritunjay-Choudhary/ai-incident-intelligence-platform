import { useQuery } from '@tanstack/react-query'

export function useApi<T>(path: string, enabled = true, poll = false) {
  return useQuery<T>({
    queryKey: ['dashboard', path],
    enabled,
    staleTime: 20_000,
    gcTime: 180_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: poll ? 60_000 : false,
    queryFn: async ({ signal }) => {
      const response = await fetch('/api/v1/dashboard' + path, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        redirect: 'error',
      })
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
