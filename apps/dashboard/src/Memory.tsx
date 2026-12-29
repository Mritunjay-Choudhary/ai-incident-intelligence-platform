import { ArrowRight, BookOpenCheck, Search as SearchIcon, ShieldCheck } from 'lucide-react'
import { Link, useSearchParams } from 'react-router-dom'
import { demoMode, useApi } from './api'
import { Button } from './components/ui/button'
import { memoryExamples } from './demo/data'
import type { Candidate, Memory, MemoryPage, Search } from './memoryTypes'
import { Badge, Empty, Pages, Result, time } from './shared'
import './memory.css'

const words = (code: string) => code.toLowerCase().replaceAll('_', ' ')
const score = (value: number | null) => value == null ? 'Unavailable' : value.toFixed(3)
const number = (value: number | null) => value?.toLocaleString(undefined, { maximumSignificantDigits: 5 }) ?? '—'

function Statistics({ stats }: Pick<MemoryPage, 'stats'>) {
  const outcomes = [
    ['Exact', stats.exact, 'var(--primary)'],
    ['Similar', stats.similar, 'var(--blue)'],
    ['No match', stats.none, 'var(--muted-foreground)'],
  ] as const
  const total = stats.exact + stats.similar + stats.none
  return <section className="memory-stats" aria-label="All memory statistics">
    <div className="panel stat">
      <span>Active memories</span><strong>{stats.active}</strong>
      <span className="muted">{stats.invalidated} invalidated</span>
    </div>
    <div className="panel stat">
      <span>LLM calls avoided</span><strong className="text-primary">{stats.avoided}</strong>
      <span className="muted">Completed reuse with zero provider attempts</span>
    </div>
    <div className="panel stat">
      <span>Retrieval outcomes · {total} searches</span>
      <div className="memory-bar" aria-hidden="true">{outcomes.map(([name, count, color]) =>
        <span key={name} style={{ flex: count, background: color }} />)}</div>
      <div className="memory-line">{outcomes.map(([name, count, color]) =>
        <span key={name}><i style={{ background: color }} />{name} <b>{count}</b></span>)}</div>
    </div>
  </section>
}

function Knowledge({ record }: { record: Memory }) {
  const errors = record.metric === '5xx_per_second'
  const latency = record.metric === 'p95_seconds'
  const unit = errors ? 'errors/s' : latency ? 's' : ''
  const path = '/incidents/' + record.incidentId
  return <article className="panel stack memory-record">
    <div className="memory-line">
      <BookOpenCheck className="text-primary" size={20} aria-hidden />
      <h2 className="mr-auto">{errors ? 'Payment 5xx errors' : latency ? 'Payment p95 latency' : 'Historical payment incident'}</h2>
      <Badge value={record.invalidated ? 'INVALIDATED' : 'VERIFIED'} />
    </div>
    <p className="muted text-xs">POST /api/payments · Verified {time(record.verifiedAt)}</p>
    <div className="memory-outcome">
      <div><small>Before</small><strong>{number(record.before)} {unit}</strong></div>
      <ArrowRight aria-hidden size={18} />
      <div><small>After</small><strong>{number(record.after)} {unit}</strong></div>
      <div><small>Threshold</small><strong>{number(record.threshold)} {unit}</strong></div>
    </div>
    <div>
      <h3>Historical evidence</h3>
      <p>{record.sources.map(words).join(' · ')} · {number(record.requests)} requests in the recovery window</p>
      <p className="muted text-xs mt-1">Recovery was observed under traffic. The cause remains unconfirmed.</p>
    </div>
    <div>
      <h3>Verified procedure</h3>
      <p>{record.action === 'PROPOSE_DISABLE_SIMULATED_ERROR' ? 'Disable the simulated payment error'
        : record.action === 'PROPOSE_DISABLE_SIMULATED_LATENCY' ? 'Disable simulated payment latency' : 'Procedure unavailable'}</p>
      <ul className="list-disc pl-5 text-sm muted">{record.validation.map(step => <li key={step}>{step}</li>)}</ul>
    </div>
    <div className="memory-line text-xs muted">
      <span>Embedding · {words(record.embedding)}</span><span className="mono">{record.id}</span>
    </div>
    <div className="memory-line mt-auto pt-3 border-t">
      <Link className="action-link" to={path + '/analysis'}>Source evidence</Link>
      <Link className="action-link" to={path + '/remediation'}>Original plan</Link>
      <Link className="action-link" to={path + '/timeline'}>Recovery timeline</Link>
    </div>
  </article>
}

export function MemoryLibrary() {
  const [params, setParams] = useSearchParams()
  const q = (params.get('q') ?? '').slice(0, 64)
  const requested = params.get('page') ?? '1'
  const page = /^(?:[1-9]\d{0,3}|10000)$/.test(requested) ? requested : '1'
  const query = useApi<MemoryPage>('/memory?' + new URLSearchParams({ page, limit: '8', ...(q && { q }) }), true, true)
  return <>
    <div>
      <h1>Incident Memory</h1>
      <p className="muted mt-1">{demoMode && <strong>Simulated data · </strong>}Verified recoveries from payment incidents. Each new correction requires independent approval.</p>
    </div>
    <Result query={query}>{data => <Statistics stats={data.stats} />}</Result>
    {demoMode && <nav className="memory-line" aria-label="Simulated retrieval examples">
      <strong>Explore a decision</strong>
      {memoryExamples.map(({ id, label }) => <Link key={id} className="action-link" to={'/incidents/' + id + '/memory'}>{label} <ArrowRight size={14} /></Link>)}
    </nav>}
    <form className="filters" role="search" onSubmit={event => {
      event.preventDefault()
      const value = String(new FormData(event.currentTarget).get('q')).trim()
      setParams(value ? { q: value } : {})
    }}>
      <label>Search knowledge records
        <input key={params.toString()} type="search" name="q" defaultValue={q} maxLength={64} placeholder="5xx, latency or memory ID" />
      </label>
      <Button type="submit"><SearchIcon />Search</Button>
      {q && <Button type="button" variant="outline" onClick={() => setParams({})}>Clear</Button>}
    </form>
    {query.data && <section className="stack" aria-label="Knowledge records">
      <p role="status" className="muted">{query.data.total} {query.data.total === 1 ? 'record' : 'records'}{q && ' matching “' + q + '”'}</p>
      {!query.data.items.length && <Empty>{q ? 'No matching records' : 'No verified recoveries on this page'}</Empty>}
      <div className="grid gap-4 xl:grid-cols-2">{query.data.items.map(record => <Knowledge key={record.id} record={record} />)}</div>
      <Pages data={query.data} go={n => setParams({ ...(q && { q }), page: String(n) })} />
    </section>}
  </>
}

function Match({ candidate, used }: { candidate: Candidate; used: boolean }) {
  const c = candidate
  return <li className="memory-match">
    <div className="memory-line">
      <Link className="action-link mono mr-auto" to={'/memory?q=' + encodeURIComponent(c.id)}>{c.id}</Link>
      {used && <strong className="text-primary">Used in RCA</strong>}
      <Badge value={c.rejection ? 'REJECTED' : c.classification ?? 'Candidate'} />
    </div>
    <dl className="memory-factors">
      <div><dt>Hybrid score</dt><dd>{score(c.score)}</dd></div>
      <div><dt>Fingerprint</dt><dd>{c.fingerprint ? 'Matched' : 'No match'}</dd></div>
      <div><dt>Full text</dt><dd>{score(c.lexical)}</dd></div>
      <div><dt>Vector cosine</dt><dd>{score(c.cosine)}</dd></div>
    </dl>
    <p>{c.rejection ? 'Excluded · ' + words(c.rejection) : c.reuseRejection ? 'Reuse denied · ' + words(c.reuseRejection)
      : c.classification === 'EXACT_MATCH' ? 'Corroborated fingerprint at search time. Revalidation required.' : 'Comparison only'}</p>
  </li>
}

const explanations: Record<string, string> = {
  REUSED: 'Verified reuse · The worker built a new assessment from current evidence without calling the LLM.',
  ASSISTED: 'Assisted RCA · The provider received a bounded historical comparison. Only current evidence can be cited.',
  FRESH: 'Fresh RCA · The provider received current observations without historical context.',
}

export function MemoryDecisions({ id }: { id: string }) {
  const query = useApi<{ searches: Search[] }>('/incidents/' + id + '/memory', true, true)
  return <section className="stack">
    <div>
      <h2>Memory retrieval</h2>
      <p className="muted">{demoMode && <strong>Simulated data · </strong>}Vector cosine measures language similarity. Exact reuse also requires fresh corroboration, verified recovery and compatible policy.</p>
      <p className="muted text-xs mt-1">Hybrid ranking combines a fingerprint match (50%), full text (20%) and positive cosine similarity (30%). Showing up to ten recent searches.</p>
    </div>
    <Result query={query}>{({ searches }) => searches.length ? <>
      {searches.map(search => <article className="panel stack" key={search.id}>
        <div className="memory-line">
          <Badge value={search.classification} />
          <span className="muted text-xs">{time(search.createdAt)} · Vector {words(search.vectorStatus)}</span>
        </div>
        {search.reason && <p>Decision reason · {words(search.reason)}</p>}
        <div className="bg-muted rounded-lg p-4">
          <h3 className="flex gap-2 items-center mb-1"><ShieldCheck aria-hidden size={17} />RCA provenance</h3>
          <p>{search.mode && explanations[search.mode] || 'No completed assessment linked to this search.'}</p>
          <Link className="action-link mt-2" to={'/incidents/' + id + '/analysis'}>Review current citations</Link>
        </div>
        <h3>Retrieval candidates · {search.candidates.length}</h3>
        <ul className="stack">{search.candidates.map(candidate =>
          <Match key={candidate.id} candidate={candidate} used={candidate.id === search.memoryId} />)}</ul>
      </article>)}
    </> : <Empty>No recorded memory searches for this incident</Empty>}</Result>
  </section>
}
