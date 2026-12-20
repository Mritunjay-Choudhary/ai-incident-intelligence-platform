import { useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'
import { post, useApi } from './api'
import { useSession } from './Session'
import { Badge, Empty, Result, time } from './shared'
import { Button } from './components/ui/button'
import { Reference } from './evidence/Reference'

interface Execution {
  id: string
  planId: string
  incidentId: string
  rootCauseAnalysisId: string
  action: string
  target: string
  profile: string
  policyVersion: string
  policy: Record<string, string | number>
  planInputHash: string
  faultRevision: string
  simulatorInstance: string
  approvalDigest: string
  version: number
  requestedBy: string
  approvedBy: string | null
  requestedAt: string
  approvedAt: string | null
  expiresAt: string
  dispatchDeadline: string | null
  approvalExpired: boolean
  state: string
  risk: string
  rationale: string
  limitations: string[]
  evidence: {
    source: string
    pointer: string
    collectionId: string
    evidenceAnalysisId: string
    rcaEvidenceId: string | null
  }[]
  application: string | null
  code: string | null
  recovery: {
    status: string
    at?: number
    windowStart?: number
    value?: number
    requests?: number
  } | null
  events: { at: string; type: string; operator: string; recovery: string | null }[]
  auditTruncated: boolean
}

type Command = 'approve' | 'reject' | 'execute' | 'reconcile'

function useCommand() {
  const client = useQueryClient()
  const { csrfToken } = useSession()
  const locked = useRef(false)
  const mutation = useMutation({
    // Never queue an offline confirmation for later dispatch.
    networkMode: 'always',
    retry: false,
    mutationFn: ({ path, body }: { path: string; body: object }) => {
      if (!csrfToken) throw new Error('403')
      return post<{ id: string; state: string }>(path, body, csrfToken)
    },
    onSettled: async () => {
      await client.invalidateQueries({
        predicate: ({ queryKey }) => queryKey[0] === 'dashboard' && queryKey[1] !== '/session',
      })
    },
  })
  // React Query notifies observers asynchronously. Guard the gap before the
  // button becomes disabled, including very fast repeat clicks.
  function submit(...args: Parameters<typeof mutation.mutate>) {
    if (locked.current) return
    locked.current = true
    mutation.mutateAsync(...args).catch(() => {
      // Failure is rendered from mutation.error. Never resubmit here.
    }).finally(() => { locked.current = false })
  }
  return { submit, error: mutation.error, isPending: mutation.isPending }
}

const conflicts = new Map([
  ['STALE_REVIEW', 'A newer decision was recorded. Review the updated execution before acting.'],
  ['FAULT_REVISION_CONFLICT', 'The simulator or fault revision changed. This approval cannot be used.'],
  ['SIMULATOR_CREDENTIAL_REQUIRED', 'Simulator access is not configured on the ingestion server.'],
  ['SIMULATOR_UNAVAILABLE', 'The simulator could not be reached. Check the current execution state.'],
  ['LIVE_SYMPTOM_UNVERIFIED', 'Fresh payment metrics did not confirm the symptom. Check traffic and telemetry.'],
  ['DISPATCH_STILL_ACTIVE', 'The dispatch window is still open. Wait for it to close before reconciling.'],
  ['TARGET_BUSY_OR_CONCURRENT_CHANGE', 'Another execution may hold the simulator. Inspect outstanding executions.'],
  ['EVIDENCE_OR_PLAN_SUPERSEDED', 'Newer evidence or a newer plan exists. Review the latest plan.'],
])

function Failure({ error }: { error: Error | null }) {
  if (!error) return null
  const message = typeof error.cause === 'string' && conflicts.get(error.cause)
  if (message) return <p className="red" role="alert">{message}</p>
  return (
    <p className="red" role="alert">
      {error.message === '403' ? 'Access denied. Check your session and role.'
        : ['400', '404', '409', '422'].includes(error.message)
          ? 'Action declined. Check eligibility, the latest revision and the approval window.'
          : 'Outcome unknown. Check the execution and audit history before taking further action. No retry was sent.'}
    </p>
  )
}

export function RequestExecution({ planId, action, stale }: { planId: string; action: string; stale: boolean }) {
  const navigate = useNavigate()
  const mutation = useCommand()
  return (
    <div className="history-row">
      <span className="mr-auto">Disable simulated {action.endsWith('ERROR') ? 'errors' : 'latency'}</span>
      <Button
        disabled={stale || mutation.isPending}
        onClick={() => mutation.submit(
          { path: '/executions', body: { planId, action } },
          { onSuccess: ({ id }) => navigate('/executions/' + id) },
        )}
      >
        Request execution
      </Button>
      <Failure error={mutation.error} />
    </div>
  )
}

function Controls({ item, stale }: { item: Execution; stale: boolean }) {
  const { user, executionEnabled, mutationsEnabled } = useSession()
  const mutation = useCommand()
  const [confirming, setConfirming] = useState(false)
  const { state, approvalDigest, version, requestedBy, approvalExpired } = item
  const operator = mutationsEnabled && user?.role === 'operator'
  const approver = mutationsEnabled && user?.role === 'approver'
  const pending = state === 'REQUESTED' || state === 'APPROVED'
  const self = user?.username.toLowerCase() === requestedBy.toLowerCase()
  const busy = stale || mutation.isPending

  function send(command: Command) {
    if (busy) return
    setConfirming(false)
    mutation.submit({
      path: '/executions/' + item.id + '/' + command,
      body: { approvalDigest, version, ...(command === 'execute' && { confirm: true }) },
    })
  }

  return (
    <div className="stack border-t pt-4">
      {pending && approvalExpired ? (
        <p className="red">The approval window has expired. Obtain a fresh plan.</p>
      ) : pending && approver ? (
        <>
          {state === 'REQUESTED' && (
            <p>{self ? 'Another approver must review your request.'
              : 'Approval binds the exact action and revision shown above. Execution requires separate confirmation.'}</p>
          )}
          {state === 'APPROVED' && <p>Approved. You can revoke approval before dispatch.</p>}
          <div className="flex flex-wrap gap-2">
            {state === 'REQUESTED' && !self &&
              <Button disabled={busy} onClick={() => send('approve')}>Approve</Button>}
            <Button variant="outline" disabled={busy} onClick={() => send('reject')}>Reject</Button>
          </div>
        </>
      ) : state === 'REQUESTED' ? (
        <p>Awaiting independent approval.</p>
      ) : state === 'APPROVED' ? (
        !operator || !executionEnabled ? (
          <p>{executionEnabled ? 'Awaiting operator confirmation.' : 'Execution is disabled.'}</p>
        ) : confirming ? (
          <div className="stack rounded-lg bg-muted p-4">
            <h3>Confirm simulator change</h3>
            <p>Apply {item.action} to {item.target} ({item.profile}) now?</p>
            <p className="mono">Fault revision {item.faultRevision}</p>
            <div className="flex flex-wrap gap-2">
              <Button disabled={busy} onClick={() => send('execute')}>Confirm execution</Button>
              <Button variant="outline" onClick={() => setConfirming(false)}>Cancel</Button>
            </div>
          </div>
        ) : (
          <Button className="w-fit" disabled={busy} onClick={() => setConfirming(true)}>Execute</Button>
        )
      ) : (
        <>
          {state === 'REJECTED' && <p>This request was rejected.</p>}
          {state === 'EXPIRED' && <p>This request expired. Obtain a fresh plan.</p>}
          {state === 'BLOCKED' && <p>Execution blocked. Check the recorded outcome and evidence.</p>}
          {['UNCERTAIN', 'EXECUTING'].includes(state) &&
            <p>Dispatch is unresolved. Do not repeat execution. Reconcile after the dispatch window closes.</p>}
          {state === 'APPLIED' && <p>Change applied. Verify recovery independently.</p>}
          {operator && ['UNCERTAIN', 'EXECUTING', 'APPLIED'].includes(state) &&
            !(state === 'APPLIED' && item.recovery?.status === 'SYMPTOM_BELOW_THRESHOLD') && (
            <div className="flex flex-wrap gap-3 items-center">
              <Button variant="outline" disabled={busy} onClick={() => send('reconcile')}>Reconcile</Button>
              <span className="muted">Check current observations without resending the change.</span>
            </div>
          )}
        </>
      )}
      {mutation.isPending && <p role="status">Checking execution state…</p>}
      <Failure error={mutation.error} />
    </div>
  )
}

function Binding({ item }: { item: Execution }) {
  return (
    <section className="panel stack">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="mr-auto">Disable simulated payment {item.action.endsWith('ERROR') ? 'errors' : 'latency'}</h2>
        <Badge value={item.state} />
      </div>
      <p className="mono muted">{item.action}</p>
      <dl className="record-grid">
        <div><dt>Target</dt><dd>{item.target} ({item.profile})</dd></div>
        <div><dt>Requested by</dt><dd>{item.requestedBy} · {time(item.requestedAt)}</dd></div>
        <div><dt>Approved by</dt><dd>{item.approvedBy ?? '—'} {item.approvedAt && time(item.approvedAt)}</dd></div>
        <div><dt>Simulator instance</dt><dd className="mono">{item.simulatorInstance}</dd></div>
        <div><dt>Fault revision</dt><dd className="mono">{item.faultRevision}</dd></div>
        <div><dt>Approval expiry (UTC)</dt><dd className="mono">{item.expiresAt}</dd></div>
        <div><dt>Plan</dt><dd className="mono">{item.planId}</dd></div>
        <div><dt>Plan input hash</dt><dd className="mono">{item.planInputHash}</dd></div>
        <div><dt>Approval digest</dt><dd className="mono">{item.approvalDigest}</dd></div>
        <div><dt>Execution · version {item.version}</dt><dd className="mono">{item.id}</dd></div>
      </dl>
      <details>
        <summary>Execution policy {item.policyVersion}</summary>
        <dl className="record-grid mt-4">
          {Object.entries(item.policy).map(([key, value]) => (
            <div key={key}><dt>{key}</dt><dd>{value}</dd></div>
          ))}
        </dl>
      </details>
    </section>
  )
}

function SupportingEvidence({ item }: { item: Execution }) {
  // A single citation can cover several pointers, such as a series and its sample.
  const groups = new Map<string, Execution['evidence']>()
  for (const ref of item.evidence) {
    const key = [ref.collectionId, ref.evidenceAnalysisId, ref.source, ref.rcaEvidenceId].join('/')
    const refs = groups.get(key) ?? []
    refs.push(ref)
    groups.set(key, refs)
  }
  return (
    <>
      <p className="mono">RCA report {item.rootCauseAnalysisId}</p>
      {Array.from(groups, ([key, refs]) => {
        const ref = refs[0]
        return (
          <div key={key} className="bg-muted rounded-lg p-3 grid gap-2">
            <h3 className="capitalize">{ref.source}</h3>
            <div className="mono muted">
              <p>Collection {ref.collectionId}</p>
              <p>Analysis {ref.evidenceAnalysisId}</p>
              {refs.map((r, i) => <p key={i}>{r.pointer}</p>)}
            </div>
            {ref.rcaEvidenceId ? (
              <Reference id={ref.rcaEvidenceId}
                path={'/incidents/' + item.incidentId + '/reports/' + item.rootCauseAnalysisId} />
            ) : <p>Citation unavailable</p>}
          </div>
        )
      })}
    </>
  )
}

function Observations({ item }: { item: Execution }) {
  const { recovery } = item
  return (
    <section className="panel stack">
      <h2>Outcome and recovery</h2>
      <dl className="record-grid">
        <div><dt>Application</dt><dd>{item.application ?? 'No result'}</dd></div>
        {item.code && <div><dt>Reason</dt><dd>{item.code}</dd></div>}
        {item.dispatchDeadline && <div><dt>Dispatch deadline</dt><dd>{time(item.dispatchDeadline)}</dd></div>}
        <div><dt>Recovery</dt><dd>{recovery?.status ?? 'No observation'}</dd></div>
        {recovery?.at && <div><dt>Observed</dt><dd>{time(new Date(recovery.at).toISOString())}</dd></div>}
        {recovery?.windowStart && <div><dt>Window start</dt><dd>{time(new Date(recovery.windowStart).toISOString())}</dd></div>}
        {recovery?.requests != null && <div><dt>Requests</dt><dd>{recovery.requests}</dd></div>}
        {recovery?.value != null && <div><dt>{item.action.endsWith('ERROR') ? 'Errors per second' : 'P95 seconds'}</dt><dd>{recovery.value}</dd></div>}
      </dl>
    </section>
  )
}

export function Review() {
  const { id = '' } = useParams()
  const valid = /^[a-f0-9]{64}$/.test(id)
  const query = useApi<Execution>('/executions/' + id, valid, true)
  if (!valid) return <Empty>Invalid execution identifier</Empty>
  return (
    <>
      <Link to="/executions" className="action-link w-fit"><ArrowLeft size={16} /> Executions</Link>
      <h1>Execution review</h1>
      <Result query={query}>
        {(item) => (
          <>
            <Binding item={item} />
            <section className="panel stack">
              <div className="flex flex-wrap gap-3 items-center">
                <h2 className="mr-auto">Supporting evidence</h2>
                <Badge value={item.risk + ' risk'} />
              </div>
              <p>{item.rationale}</p>
              <p>Limitations · {item.limitations.join(', ') || 'None recorded'}</p>
              <p className="muted">Correlated observations do not establish the cause of an incident.</p>
              <SupportingEvidence item={item} />
              <Controls key={item.id + item.approvalDigest + item.version} item={item}
                stale={query.isError || query.isFetching} />
            </section>
            <Observations item={item} />
            <section className="panel stack">
              <h2>Audit history</h2>
              <ol>
                {item.events.map((event, i) => (
                  <li className="history-row" key={i}>
                    <Badge value={event.type} />
                    <span>{event.operator}</span>
                    {event.recovery}
                    <span className="muted ml-auto">{time(event.at)}</span>
                  </li>
                ))}
              </ol>
              <Link className="action-link w-fit" to={'/audit?executionId=' + item.id}>
                {item.auditTruncated ? 'View all audit events' : 'View execution audit'}
              </Link>
            </section>
          </>
        )}
      </Result>
    </>
  )
}
