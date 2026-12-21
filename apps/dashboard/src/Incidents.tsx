import { lazy, Suspense, useState } from 'react'
import { Link, NavLink, useParams, useSearchParams } from 'react-router-dom'
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  CircleCheck,
  Layers3,
  Search,
  Siren,
  TriangleAlert,
} from 'lucide-react'
import { demoMode, useApi, type Incident, type Page } from './api'
import { Badge, Empty, Pages, Result, time } from './shared'
import { Button } from './components/ui/button'
import { History } from './History'

const ActivityChart = lazy(() => import('./ActivityChart'))
const Evidence = import.meta.env.MODE === 'demo' ? null
  : lazy(async () => ({ default: (await import('./Evidence')).Evidence }))

export interface Summary {
  total: number
  active: number
  criticalActive: number
  resolved: number
  activity: { date: string; started: number; resolved: number }[]
  recent: Incident[]
}

function IncidentList({ items }: { items: Incident[] }) {
  if (!items.length) return <Empty>No incidents found</Empty>
  return (
    <div className="table-wrap">
      <table className="incident-list">
        <thead>
          <tr>
            <th>Incident</th>
            <th>Service</th>
            <th>Severity</th>
            <th>Status</th>
            <th>Updated</th>
          </tr>
        </thead>
        <tbody>
          {items.map((row) => (
            <tr key={row.id}>
              <td>
                <Link to={'/incidents/' + row.id} className="record-link">
                  {row.title}
                </Link>
              </td>
              <td className="mono">{row.service}</td>
              <td>
                <Badge value={row.severity} />
              </td>
              <td>
                <Badge value={row.status} />
              </td>
              <td className="muted"><span className="sm:hidden">Updated </span>{time(row.updatedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function Overview() {
  const query = useApi<Summary>('/overview', true, true)
  const stats = [
    ['Total incidents', 'total', Layers3, 'blue'],
    ['Active', 'active', Activity, 'teal'],
    ['Critical active', 'criticalActive', TriangleAlert, 'red'],
    ['Resolved', 'resolved', CircleCheck, 'green'],
  ] as const
  return (
    <>
      <h1>Incident overview</h1>
      <Result query={query}>
        {(data) => (
          <>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 md:gap-5">
              {stats.map(([title, key, Icon, tone]) => (
                <section className="panel stat" key={key}>
                  <span className="muted">{title}</span>
                  <span className={'stat-icon ' + tone}>
                    <Icon size={20} />
                  </span>
                  <strong>{data[key].toLocaleString()}</strong>
                </section>
              ))}
            </div>
            <section className="panel">
              <div className="flex justify-between gap-3 flex-wrap mb-5 items-center">
                <div>
                  <h2>Incident activity</h2>
                  <p className="muted text-xs mt-1">
                    {demoMode ? '14 days of demo activity · UTC' : 'Last 14 days · UTC'}
                  </p>
                </div>
                <div className="flex gap-4 text-xs">
                  <span>
                    <i className="key bg-primary" />
                    Started
                  </span>
                  <span>
                    <i className="key bg-[#8b83eb]" />
                    Resolved
                  </span>
                </div>
              </div>
              {data.activity.length ? (
                <>
                  <Suspense fallback={<p role="status" className="h-[208px] grid place-items-center muted">Loading chart…</p>}>
                    <ActivityChart data={data} />
                  </Suspense>
                  <ul className="sr-only">
                    {data.activity.map((a) => (
                      <li key={a.date}>
                        {a.date}: {a.started} started, {a.resolved} resolved
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <Empty>No activity available</Empty>
              )}
            </section>
            <section className="panel">
              <div className="flex justify-between items-center mb-3">
                <h2>Recent incidents</h2>
                <Link to="/incidents" className="action-link">
                  View all <ArrowRight size={15} />
                </Link>
              </div>
              <IncidentList items={data.recent} />
            </section>
          </>
        )}
      </Result>
    </>
  )
}

export function Explorer() {
  const [search, setSearch] = useSearchParams()
  const filters = new URLSearchParams(search)
  filters.set('limit', '15')
  const query = useApi<Page<Incident>>('/incidents?' + filters, true, true)
  return (
    <>
      <h1>Incidents</h1>
      <section className="panel stack">
        <form
          className="filters"
          key={search.toString()}
          onSubmit={(e) => {
            e.preventDefault()
            const next = new URLSearchParams()
            new FormData(e.currentTarget).forEach((value, key) => {
              const s = String(value).trim()
              if (s) next.set(key, s)
            })
            setSearch(next)
          }}
        >
          <label>
            Search
            <input
              name="q"
              maxLength={80}
              defaultValue={search.get('q') ?? ''}
              placeholder="Incident title"
            />
          </label>
          <label>
            Service
            <input
              name="service"
              maxLength={64}
              defaultValue={search.get('service') ?? ''}
              placeholder="Exact name"
            />
          </label>
          <label>
            Status
            <select name="status" defaultValue={search.get('status') ?? ''}>
              <option value="">All statuses</option>
              {['OPEN', 'FIRING', 'ACKNOWLEDGED', 'RESOLVED', 'CLOSED'].map((s) => (
                <option key={s} value={s}>
                  {s.toLowerCase()}
                </option>
              ))}
            </select>
          </label>
          <label>
            Severity
            <select name="severity" defaultValue={search.get('severity') ?? ''}>
              <option value="">All levels</option>
              {['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].map((s) => (
                <option key={s} value={s}>
                  {s.toLowerCase()}
                </option>
              ))}
            </select>
          </label>
          <label>
            Sort by
            <select name="sort" defaultValue={search.get('sort') ?? 'startedAt'}>
              <option value="startedAt">Started</option>
              <option value="updatedAt">Updated</option>
              <option value="severity">Severity</option>
            </select>
          </label>
          <label>
            Order
            <select name="order" defaultValue={search.get('order') ?? 'desc'}>
              <option value="desc">Descending</option>
              <option value="asc">Ascending</option>
            </select>
          </label>
          <Button type="submit">
            <Search />
            Search
          </Button>
          <Button type="reset" variant="ghost" onClick={() => setSearch({})}>
            Clear
          </Button>
        </form>
        <Result query={query}>
          {(data) => (
            <div>
              <IncidentList items={data.items} />
              <Pages
                data={data}
                go={(page) => {
                  search.set('page', String(page))
                  setSearch(search)
                }}
              />
            </div>
          )}
        </Result>
      </section>
    </>
  )
}

interface Alert {
  id: string
  alertName: string
  currentStatus: string
  startsAt: string
  endsAt: string | null
}
interface Event {
  id: string
  at: string
  type: string
  description: string
}
function LinkedRecords({ id, timeline }: { id: string; timeline: boolean }) {
  const [page, go] = useState(1)
  const path = timeline ? 'timeline' : 'alerts'
  const query = useApi<Page<Alert | Event>>(
    '/incidents/' + id + '/' + path + '?limit=20&page=' + page,
    true,
    true,
  )
  return (
    <section className="panel stack">
      <h2>{timeline ? 'Incident timeline' : 'Linked alerts'}</h2>
      <Result query={query}>
        {(data) => (
          <div>
            {!data.items.length && <Empty>No {timeline ? 'events' : 'alerts'} found</Empty>}
            {data.items.map((item) => (
              <div className="history-row" key={item.id}>
                {'at' in item ? (
                  <>
                    <div className="muted text-xs">{time(item.at)}</div>
                    <div>
                      <Badge value={item.type} />
                      <p className="mt-1">{item.description}</p>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex gap-2 items-center flex-wrap">
                      <Siren size={16} />
                      <strong>{item.alertName}</strong>
                      <Badge value={item.currentStatus} />
                    </div>
                    <div className="muted text-xs">
                      Started {time(item.startsAt)} · Ended {time(item.endsAt)}
                    </div>
                  </>
                )}
              </div>
            ))}
            <Pages data={data} go={go} />
          </div>
        )}
      </Result>
    </section>
  )
}

interface DemoEvidence {
  collectionStatus: 'COMPLETE' | 'PARTIAL'
  observations: { source: 'metrics' | 'logs' | 'traces'; summary: string }[]
  assessment: string
  recommendations: { action: string; rationale: string }[]
}

function DemonstrationEvidence({ id }: { id: string }) {
  const query = useApi<DemoEvidence>('/incidents/' + id + '/demo-evidence')
  return (
    <Result query={query}>
      {(data) => (
        <>
          <section className="panel stack">
            <div className="flex flex-wrap items-center gap-3">
              <h2>Evidence</h2>
              <Badge value={data.collectionStatus} />
            </div>
            <dl className="stack">
              {data.observations.map(({ source, summary }) => (
                <div key={source}>
                  <dt className="font-semibold capitalize">{source}</dt>
                  <dd>{summary}</dd>
                </div>
              ))}
            </dl>
          </section>
          <section className="panel stack">
            <h2>Assessment</h2>
            <p>{data.assessment}</p>
            <h2>Recommendations</h2>
            {data.recommendations.length ? (
              <ul className="stack">
                {data.recommendations.map(({ action, rationale }, index) => (
                  <li key={index}>
                    <strong>{action}</strong>
                    <p>{rationale}</p>
                  </li>
                ))}
              </ul>
            ) : <Empty>No recommendations recorded</Empty>}
          </section>
        </>
      )}
    </Result>
  )
}

const tabs = demoMode ? {
  overview: 'Overview',
  alerts: 'Alerts',
  evidence: 'Evidence',
  timeline: 'Timeline',
} : {
  overview: 'Overview',
  alerts: 'Alerts',
  metrics: 'Metrics',
  logs: 'Logs',
  traces: 'Traces',
  analysis: 'AI analysis',
  remediation: 'Remediation',
  timeline: 'Timeline',
}
export function Detail() {
  const { id = '', tab = 'overview' } = useParams()
  const valid = /^[a-f0-9-]{36}$/i.test(id)
  const query = useApi<Incident>('/incidents/' + id, valid, true)
  return (
    <>
      <Link to="/incidents" className="action-link w-fit">
        <ArrowLeft size={16} />
        Incidents
      </Link>
      {!valid ? (
        <Empty>Invalid incident identifier</Empty>
      ) : (
        <Result query={query}>
          {(data) => (
            <>
              <div className="flex flex-wrap gap-3 items-center">
                <h1>{data.title}</h1>
                <Badge value={data.severity} />
                <Badge value={data.status} />
              </div>
              <nav className="tabs" aria-label="Incident sections">
                {Object.entries(tabs).map(([key, name]) => (
                  <NavLink
                    key={key}
                    to={'/incidents/' + id + '/' + key}
                    className={tab === key ? 'current' : ''}
                  >
                    {name}
                  </NavLink>
                ))}
              </nav>
              {tab === 'overview' ? (
                <section className="panel stack">
                  <h2>Incident details</h2>
                  <dl className="record-grid">
                    <div>
                      <dt>Service</dt>
                      <dd>{data.service}</dd>
                    </div>
                    <div>
                      <dt>Linked alerts</dt>
                      <dd>{data.alertCount}</dd>
                    </div>
                    <div>
                      <dt>Incident ID</dt>
                      <dd className="mono">{data.id}</dd>
                    </div>
                    <div>
                      <dt>Started</dt>
                      <dd>{time(data.startedAt)}</dd>
                    </div>
                    <div>
                      <dt>Updated</dt>
                      <dd>{time(data.updatedAt)}</dd>
                    </div>
                    <div>
                      <dt>Resolved</dt>
                      <dd>{time(data.resolvedAt)}</dd>
                    </div>
                  </dl>
                </section>
              ) : tab === 'alerts' || tab === 'timeline' ? (
                <LinkedRecords id={id} timeline={tab === 'timeline'} />
              ) : import.meta.env.MODE === 'demo' ? (
                tab === 'evidence' ? <DemonstrationEvidence id={id} /> : <Empty>Unknown incident section</Empty>
              ) : tab === 'remediation' ? (
                <History view="plans" incidentId={id} />
              ) : Evidence && (tab === 'analysis' || tab === 'metrics' || tab === 'traces' || tab === 'logs') ? (
                <Suspense fallback={<p>Loading evidence…</p>}>
                  <Evidence incidentId={id} tab={tab} />
                </Suspense>
              ) : (
                <Empty>Unknown incident section</Empty>
              )}
            </>
          )}
        </Result>
      )}
    </>
  )
}
