import { useState, type ReactNode } from 'react'
import { Button } from '../components/ui/button'
import { requestError, useApi } from '../api'

export function Fetch<T>({ path, poll = false, children }: { path: string; poll?: boolean; children: (data: T) => ReactNode }) {
  const query = useApi<T>(path, true, poll)
  return <>
    {query.isError && <div className="ev-row" role="alert">
      {query.data ? 'Refresh failed. Showing cached evidence.' : requestError(query.error, 'Evidence unavailable.')}
      <Button variant="outline" size="sm" disabled={query.isFetching} onClick={() => query.refetch()}>Retry</Button>
    </div>}
    {query.data ? children(query.data) : !query.isError && <div role="status">Loading evidence…</div>}
  </>
}

type Citation = { status:string; observations:{ source:string; ref:string; summary:string }[] }

export function Reference({ path, id }: { path: string; id: string }) {
  const [open, setOpen] = useState(false)
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>Evidence {id}</summary>
    {open && <Fetch<Citation> path={path + '/citations/' + encodeURIComponent(id)}>{data =>
      data.status === 'RESOLVED'
        ? data.observations.map((item, index) => <div key={index}>
          <code>{item.source} · {item.ref}</code><p>{item.summary}</p>
        </div>)
        : <p role="status">{data.status === 'STALE' ? 'Stale citation. The source has changed.' : 'Original observation missing.'}</p>
    }</Fetch>}
  </details>
}
