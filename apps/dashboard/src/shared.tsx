import type { ReactNode } from 'react'
import { AlertTriangle, ChevronLeft, ChevronRight, Inbox, LoaderCircle } from 'lucide-react'
import type { UseQueryResult } from '@tanstack/react-query'
import { Button } from './components/ui/button'
import type { Page } from './api'

export function time(date: string | null) {
  return date ? (
    <time dateTime={date} title={date}>
      {new Date(date).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })}
    </time>
  ) : (
    '—'
  )
}

export function Badge({ value }: { value: string }) {
  return (
    <span className="badge" data-status={value}>
      {value.toLowerCase().replaceAll('_', ' ')}
    </span>
  )
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="placeholder">
      <Inbox size={24} />
      {children}
    </div>
  )
}

export function Result<T>({
  query,
  children,
}: {
  query: UseQueryResult<T>
  children: (data: T) => ReactNode
}) {
  const status = query.error?.message
  if (query.isPending)
    return (
      <div role="status" className="placeholder">
        <LoaderCircle className="animate-spin" />
        Loading records…
      </div>
    )
  return (
    <>
      {query.isError && (
        <div className="error-state" role="alert">
          <AlertTriangle size={18} />
          {query.data
            ? 'Refresh failed. Showing cached data.'
            : status === '404'
              ? 'Record not found.'
              : ['401', '403'].includes(status ?? '')
                ? 'Access denied. Check local dashboard configuration.'
                : 'Could not load records.'}
          <Button
            variant="outline"
            size="sm"
            disabled={query.isFetching}
            onClick={() => query.refetch()}
          >
            Retry
          </Button>
        </div>
      )}
      {query.data !== undefined && children(query.data)}
    </>
  )
}

export function Pages<T>({ data, go }: { data: Page<T>; go: (page: number) => void }) {
  const { page, total, limit } = data
  if (page === 1 && total <= limit) return null
  return (
    <div className="flex items-center gap-2 mt-4 text-xs muted">
      <span className="mr-auto">{total.toLocaleString()} records</span>
      <Button
        size="icon"
        variant="outline"
        aria-label="Previous page"
        disabled={page <= 1}
        onClick={() => go(page - 1)}
      >
        <ChevronLeft />
      </Button>
      Page {page}
      <Button
        size="icon"
        variant="outline"
        aria-label="Next page"
        disabled={page * limit >= total}
        onClick={() => go(page + 1)}
      >
        <ChevronRight />
      </Button>
    </div>
  )
}
