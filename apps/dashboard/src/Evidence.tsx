import { useState, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from './components/ui/button'
import { useApi, type Page } from './api'
import { Measurements, LogList, TraceWaterfall, type Metric, type Log, type Trace } from './evidence/Signals'
import './evidence.css'

type Source = 'metrics' | 'logs' | 'traces'
type Snapshot = { collectionId: string; capturedAt: string; windowStart: string; windowEnd: string; status: string }
type Series = Page<Metric | Log | Trace> & { status: string; truncated: boolean }

function Pages({ data, select }: { data: Page<unknown>; select: (page: number) => void }) {
  const { page, limit, total } = data
  if (total <= limit && page === 1) return null
  return <div className="ev-row">
    <Button variant="outline" size="sm" disabled={page <= 1} aria-label="Previous page"
      onClick={() => select(page - 1)}><ChevronLeft /></Button>
    <span className="muted">Page {page} of {Math.ceil(total / limit)}</span>
    <Button variant="outline" size="sm" disabled={limit * page >= total} aria-label="Next page"
      onClick={() => select(page + 1)}><ChevronRight /></Button>
  </div>
}

function Fetch<T>({ path, children }: { path: string; children: (data: T) => ReactNode }) {
  const query = useApi<T>(path)
  return <>
    {query.isError && <div className="ev-row" role="alert">
      {query.data ? 'Refresh failed. Showing cached evidence.' : 'Evidence unavailable.'}
      <Button variant="outline" size="sm" disabled={query.isFetching} onClick={() => query.refetch()}>Retry</Button>
    </div>}
    {query.data ? children(query.data) : !query.isError && <div role="status">Loading evidence…</div>}
  </>
}

function Versions<T>({ path, label, identity, describe, children }: {
  path: string; label: string; identity: (item: T) => string; describe: (item: T) => string
  children: (item: T) => ReactNode
}) {
  const [page, setPage] = useState(1)
  const [id, setId] = useState('')
  return <Fetch<Page<T>> path={path + '?page=' + page + '&limit=10'}>{data => {
    const choice = data.items.find(item => identity(item) === id) ?? data.items[0]
    return <>
      <div className="ev-row">
        {choice && <label>{label}
          <select aria-label={label} value={identity(choice)} onChange={event => setId(event.target.value)}>
            {data.items.map(item => <option key={identity(item)} value={identity(item)}>
              {describe(item)} · {identity(item).slice(0,8)}
            </option>)}
          </select>
        </label>}
        <Pages data={data} select={p => { setId(''); setPage(p) }} />
      </div>
      {choice ? <div className="ev-stack" key={identity(choice)}>{children(choice)}</div>
        : <p className="muted">No {label.toLowerCase()} records on this page.</p>}
    </>
  }}</Fetch>
}

const notices: Record<string,string> = {
  MISSING: 'No evidence has been stored for this source.',
  FAILED: 'Collection failed for this source.',
  EMPTY: 'The source returned no observations.',
  PARTIAL: 'Only part of the evidence is available.',
}

const counts = {
  metrics: ['series segment', 'series segments'],
  logs: ['log entry', 'log entries'],
  traces: ['trace', 'traces'],
}

function Signals({ path, source }: { path: string; source: Source }) {
  const [page, setPage] = useState(1)
  const [level, setLevel] = useState('')
  const [q, setQuery] = useState('')
  const params = new URLSearchParams({ page: String(page), limit: source === 'logs' ? '20' : '4' })
  if (level) params.set('level',level)
  if (q) params.set('q',q)
  return <>
    {source === 'logs' && <form className="ev-row" role="search" onSubmit={event => {
      event.preventDefault()
      setQuery(String(new FormData(event.currentTarget).get('query')).trim())
      setPage(1)
    }}>
      <input name="query" type="search" maxLength={80} placeholder="Search logs" aria-label="Search logs" />
      <select aria-label="Log severity" value={level} onChange={e => { setLevel(e.target.value); setPage(1) }}>
        <option value="">All severities</option>
        {['TRACE','DEBUG','INFO','WARN','ERROR','FATAL','CRITICAL','UNKNOWN'].map(name => <option key={name}>{name}</option>)}
      </select>
      <Button size="sm">Search</Button>
      {q && <span>Matching “{q}”</span>}
    </form>}
    <Fetch<Series> path={path + '?' + params}>{data => <>
      <div className="ev-row">
        <span className="badge" data-status={data.status}>{data.status}</span>
        {notices[data.status]}
        {data.truncated && <span>Results truncated</span>}
        {data.total > 0 && <span className="muted">
          {data.total} {counts[source][data.total === 1 ? 0 : 1]}
        </span>}
        <Pages data={data} select={setPage} />
      </div>
      {!data.items.length && !['MISSING','FAILED','EMPTY'].includes(data.status) && <p>No matching observations.</p>}
      {source === 'metrics' && (data.items as Metric[]).map((metric,index) =>
        <Measurements key={page + '-' + index} metric={metric} />)}
      {source === 'logs' && data.items.length > 0 && <LogList logs={data.items as Log[]} />}
      {source === 'traces' && (data.items as Trace[]).map(trace => <TraceWaterfall key={trace.traceId} trace={trace} />)}
    </>}</Fetch>
  </>
}

type Analysis = { id: string; collectionId: string; createdAt: string; processorVersion: string }
type Report = Analysis & { evidenceAnalysisId: string; state: string; promptVersion: string; schemaVersion: string }
type FindingSet = Analysis & {
  stale: boolean | null; findings: {source:string;code:string}[]; limitations:string[]; truncated:boolean
}
type Claim = { statement: string; evidenceIds: string[]; confidence?:string|null }
type Assessment = Report & { stale:boolean | null; result: null | {
  assessment:string; summary:string; symptoms:Claim[]; hypotheses:Claim[]; supportedConclusions:Claim[]
  missingEvidence:string[]; recommendedInvestigations:string[]
}}
type Citation = { status:string; observations:{ source:string; ref:string; summary:string }[] }

function Claims({ path, list, title }: { path:string; list:Claim[]; title:string }) {
  return <section>
    <h3>{title}</h3>
    {!list.length && <p className="muted">None recorded</p>}
    {list.map((claim, i) => <div className="ev-claim" key={i}>
      <p>{claim.statement} {claim.confidence && <span className="badge">{claim.confidence} confidence</span>}</p>
      {claim.evidenceIds.map(id => <Reference key={id} id={id} path={path} />)}
    </div>)}
  </section>
}

function Reference({ path, id }: { path: string; id: string }) {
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

function Notes({ title, notes }: { title:string; notes:string[] }) {
  return <section><h3>{title}</h3>
    {notes.length ? <ul>{notes.map((note,i) => <li key={i}>{note}</li>)}</ul> : <p className="muted">None recorded</p>}
  </section>
}

function Revision({ item }: { item: Analysis & { stale:boolean|null } }) {
  return <div>
    <div className="muted">Snapshot {item.collectionId} · Processor {item.processorVersion}</div>
    {item.stale !== false && <strong role="status">{item.stale ? 'Stale evidence. The snapshot has changed.' : 'Evidence revision unverified.'}</strong>}
  </div>
}

function AnalysisHistory({ base }: { base:string }) {
  return <>
    <section className="panel ev-stack">
      <h2>Root cause analysis</h2>
      <Versions<Report> path={base + '/reports'} label="RCA report" identity={item => item.id}
        describe={item => item.createdAt + ' · ' + item.promptVersion + ' · ' + item.state}>
        {report => {
          const path = base + '/reports/' + report.id
          return <Fetch<Assessment> path={path}>{item => <>
            <Revision item={item} />
            <div className="muted">Analysis {item.evidenceAnalysisId} · Schema {item.schemaVersion}</div>
            {item.result ? <>
              <section className="ev-note"><strong>{item.result.assessment}</strong><p>{item.result.summary}</p></section>
              <Claims title="Symptoms" list={item.result.symptoms} path={path} />
              <Claims title="Hypotheses" list={item.result.hypotheses} path={path} />
              <Claims title="Supported conclusions" list={item.result.supportedConclusions} path={path} />
              <Notes title="Missing evidence" notes={item.result.missingEvidence} />
              <Notes title="Recommended investigations" notes={item.result.recommendedInvestigations} />
            </> : <p>{item.state} · No assessment available.</p>}
          </>}</Fetch>
        }}
      </Versions>
    </section>
    <section className="panel ev-stack">
      <h2>Evidence analysis</h2>
      <Versions<Analysis> path={base + '/analyses'} label="Analysis" identity={item => item.id}
        describe={item => item.createdAt + ' · ' + item.processorVersion}>
        {analysis => <Fetch<FindingSet> path={base + '/analyses/' + analysis.id}>{item => <>
          <Revision item={item} />
          <div className="muted">Analysis {item.id}</div>
          <Notes title="Findings" notes={item.findings.map(finding => finding.source + ' · ' + finding.code.replaceAll('_', ' '))} />
          <Notes title="Limitations" notes={item.limitations.map(note => note.replaceAll('_', ' '))} />
          {item.truncated && <p>Results truncated</p>}
        </>}</Fetch>}
      </Versions>
    </section>
  </>
}

export function Evidence({incidentId,tab}:{incidentId:string;tab:Source|'analysis'}) {
  const base = '/incidents/' + encodeURIComponent(incidentId)
  return <div key={base + tab} className="ev ev-stack">
    {tab === 'analysis' ? <AnalysisHistory base={base} /> :
      <section className="panel ev-stack">
        <h2>{{ metrics:'Prometheus metrics', logs:'Loki logs', traces:'Jaeger traces' }[tab]}</h2>
        <Versions<Snapshot> path={base + '/contexts'} label="Snapshot" identity={item => item.collectionId}
          describe={item => item.capturedAt + ' · ' + item.status}>
          {snapshot => <>
            <p className="muted">Window {snapshot.windowStart} – {snapshot.windowEnd}</p>
            <Signals path={base + '/contexts/' + snapshot.collectionId + '/' + tab} source={tab} />
          </>}
        </Versions>
      </section>}
  </div>
}
