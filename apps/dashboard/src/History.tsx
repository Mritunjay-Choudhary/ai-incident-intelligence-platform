import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { type Page, useApi } from './api'
import { Badge, Empty, Pages, Result, time } from './shared'
import { Button } from './components/ui/button'
import { useSession } from './Session'
import { RequestExecution } from './Review'
import { Replay } from './demo/Replay'

interface RecordBase {
  id: string
  incidentId: string
  incidentTitle: string
}
export interface Plan extends RecordBase {
  assessmentMode?: string
  memoryId?: string | null
  rootCauseAnalysisId: string
  engineVersion: string
  policyVersion: string
  catalogVersion: string
  createdAt: string
  limitations: string[]
  recommendations: {
    actionType: string
    kind: string
    priority: number
    support: string
    expiresAt: string | null
    expired: boolean
  }[]
}
export interface Execution extends RecordBase {
  planId: string
  action: string
  target: string
  state: string
  requestedAt: string
  approvedAt: string | null
  expiresAt: string
  updatedAt: string
  policyVersion: string
  recovery?: string | null
}
export interface Audit extends RecordBase {
  executionId: string
  at: string
  type: string
  action: string
  recovery?: string | null
}

function PlanDetails({ item, stale }: { item: Plan; stale: boolean }) {
  const { user, mutationsEnabled } = useSession()
  return (
    <>
      <dl className="record-grid">
        <div>
          <dt>Created</dt>
          <dd>{time(item.createdAt)}</dd>
        </div>
        <div>
          <dt>Engine / policy / catalog</dt>
          <dd>
            {item.engineVersion} / {item.policyVersion} / {item.catalogVersion}
          </dd>
        </div>
        <div>
          <dt>RCA report</dt>
          <dd className="mono">{item.rootCauseAnalysisId}</dd>
        </div>
        {item.assessmentMode && <div>
          <dt>Assessment source</dt>
          <dd><Link className="action-link" to={'/incidents/' + item.incidentId + '/memory'}>
            {item.assessmentMode === 'REUSED' ? 'Verified reuse' : item.assessmentMode === 'ASSISTED' ? 'Memory-assisted RCA' : 'Fresh RCA'}
          </Link></dd>
          {item.memoryId && <dd><Link className="action-link" to={'/memory?q=' + encodeURIComponent(item.memoryId)}>View historical record</Link></dd>}
        </div>}
      </dl>
      {item.recommendations.length === 0 ? (
        <p className="muted">No recommendations</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Priority</th>
                <th>Recommendation</th>
                <th>Kind</th>
                <th>Support</th>
                <th>Expires</th>
              </tr>
            </thead>
            <tbody>
              {item.recommendations.map((r, i) => (
                <tr key={i}>
                  <td>{r.priority}</td>
                  <td>{r.actionType}</td>
                  <td>{r.kind}</td>
                  <td>{r.support}</td>
                  <td>{time(r.expiresAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {import.meta.env.MODE !== 'demo' && mutationsEnabled && user?.role === 'operator' && !item.limitations.length &&
        item.recommendations.filter(r => r.kind === 'CONDITIONAL_CORRECTION' && r.expiresAt && r.expired === false &&
          ['PROPOSE_DISABLE_SIMULATED_ERROR', 'PROPOSE_DISABLE_SIMULATED_LATENCY'].includes(r.actionType)
        ).map(r => <RequestExecution key={r.actionType} action={r.actionType} planId={item.id} stale={stale} />)}
      {item.limitations.length > 0 && (
        <div>
          <h3>Limitations</h3>
          <ul className="list-disc pl-5 muted">
            {item.limitations.map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ul>
        </div>
      )}
    </>
  )
}

function ExecutionDetails({ item }: { item: Execution }) {
  const { user } = useSession()
  return (
    <>
      <div className="flex gap-3 items-center flex-wrap">
        <Badge value={item.state} />
        {item.action} · {item.target}
      </div>
      <dl className="record-grid">
        <div>
          <dt>Requested</dt>
          <dd>{time(item.requestedAt)}</dd>
        </div>
        <div>
          <dt>Approved</dt>
          <dd>{time(item.approvedAt)}</dd>
        </div>
        <div>
          <dt>Expires</dt>
          <dd>{time(item.expiresAt)}</dd>
        </div>
        <div>
          <dt>Last updated</dt>
          <dd>{time(item.updatedAt)}</dd>
        </div>
        <div>
          <dt>Policy</dt>
          <dd>{item.policyVersion}</dd>
        </div>
        <div>
          <dt>Plan</dt>
          <dd className="mono">{item.planId}</dd>
        </div>
        <div>
          <dt>Recovery</dt>
          <dd>{item.recovery ?? 'No observation'}</dd>
        </div>
      </dl>
      {import.meta.env.MODE !== 'demo' && user && <Link className="action-link w-fit" to={'/executions/' + item.id}>
        Review execution
      </Link>}
      <Link className="action-link w-fit" to={'/audit?executionId=' + item.id}>
        View execution audit
      </Link>
    </>
  )
}

const views = { plans: 'Remediation', executions: 'Executions', audit: 'Audit history' }
type View = keyof typeof views

export function History({ view, incidentId }: { view: View; incidentId?: string }) {
  const [search] = useSearchParams()
  const executionId = view === 'audit' ? search.get('executionId') : null
  const [selected, select] = useState(view)
  const [page, go] = useState(1)
  const params = new URLSearchParams({ page: String(page), limit: '10' })
  if (incidentId) params.set('incidentId', incidentId)
  if (executionId) params.set('executionId', executionId)
  const query = useApi<Page<Plan | Execution | Audit>>('/' + selected + '?' + params, true, true)
  return (
    <>
      {incidentId ? (
        <div className="flex gap-2 flex-wrap">
          {(['plans', 'executions', 'audit'] as const).map((k) => (
            <Button
              key={k}
              aria-pressed={selected === k}
              variant={selected === k ? 'default' : 'outline'}
              onClick={() => {
                select(k)
                go(1)
              }}
            >
              {k === 'plans' ? 'Plans' : views[k]}
            </Button>
          ))}
        </div>
      ) : (
        <h1>{views[view]}</h1>
      )}
      {import.meta.env.MODE === 'demo' && <p className="muted">
        {selected === 'plans'
          ? 'Example recommendations from synthetic test scenarios using mocked RCA.'
          : 'Sanitized simulator history and illustrative memory scenarios. All actions here are simulated.'}
      </p>}
      {import.meta.env.MODE === 'demo' && !incidentId && view === 'executions' && <Replay />}
      {executionId && (
        <p>
          Execution <span className="mono">{executionId}</span>{' '}
          <Link className="action-link" to="/audit" onClick={() => go(1)}>
            Clear filter
          </Link>
        </p>
      )}
      <Result query={query}>
        {(data) => (
          <>
            {!data.items.length && <Empty>No records found</Empty>}
            {data.items.map((item) => (
              <article key={item.id} className="panel stack">
                {!incidentId && (
                  <h2>
                    <Link className="record-link" to={'/incidents/' + item.incidentId + '/remediation'}>
                      {item.incidentTitle}
                    </Link>
                  </h2>
                )}
                {'recommendations' in item ? (
                  <PlanDetails item={item} stale={query.isError || query.isFetching} />
                ) : 'planId' in item ? (
                  <ExecutionDetails item={item} />
                ) : (
                  <div className="flex gap-3 items-center flex-wrap">
                    <Badge value={item.type} />
                    {item.action} {time(item.at)} {item.recovery}
                  </div>
                )}
                <div className="muted text-xs">
                  {'recommendations' in item ? 'Plan' : 'Execution'}{' '}
                  <span className="mono">{'executionId' in item ? item.executionId : item.id}</span>
                </div>
              </article>
            ))}
            <Pages data={data} go={go} />
          </>
        )}
      </Result>
    </>
  )
}
