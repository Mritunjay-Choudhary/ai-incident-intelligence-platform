import { Fetch } from './Reference'

const stageLabels = {
  ANALYSIS: 'Evidence analysis',
  RETRIEVAL: 'Memory retrieval',
  RCA: 'RCA generation',
  RECOMMENDATION: 'Remediation recommendation',
} as const
type Stage = keyof typeof stageLabels

const stateLabels = {
  NOT_SCHEDULED: 'Not scheduled',
  PENDING: 'Pending',
  QUEUED: 'Queued',
  PROCESSING: 'Processing',
  RETRYING: 'Retrying',
  COMPLETED: 'Completed',
  FAILED: 'Failed',
  QUOTA_DEFERRED: 'Quota deferred',
  UNCERTAIN: 'Uncertain',
  SKIPPED: 'Skipped',
  RECORDED: 'Snapshot recorded',
} as const
type State = keyof typeof stateLabels

type StatusDetails = { state: State; availableAt?: string | null; attempts?: number; failureMessage?: string }

type Status = {
  context: StatusDetails & { outcome: 'COMPLETE' | 'PARTIAL' | 'FAILED' | null }
  stages: Partial<Record<Stage, StatusDetails>>
}

function StatusLabels({ status }: { status?: StatusDetails }) {
  const { state = 'NOT_SCHEDULED', availableAt, attempts, failureMessage } = status ?? {}
  const retryAt = state === 'QUOTA_DEFERRED' || state === 'RETRYING' ? availableAt : null
  return <>
    <span className="badge" data-status={state}>{stateLabels[state]}</span>
    {attempts && state !== 'COMPLETED' ? <span className="muted">Attempts {attempts}</span> : null}
    {retryAt && <span className="muted">Retry eligible <time dateTime={retryAt}>{new Date(retryAt).toLocaleString()}</time></span>}
    {failureMessage && <span className="muted">{failureMessage}</span>}
  </>
}

export function Pipeline({ path }: { path: string }) {
  return <section className="panel ev-stack" aria-label="Incident intelligence pipeline">
    <h2>Incident intelligence pipeline</h2>
    <Fetch<Status> path={path} poll>{({ context, stages }) => <dl className="ev-pipeline">
      <div>
        <dt>Evidence collection</dt>
        <dd><StatusLabels status={context} />
          {context.outcome === 'PARTIAL' && <span className="muted">Partial evidence</span>}
          {context.state === 'RECORDED' && context.outcome === 'FAILED' && <span className="muted">Collection failed</span>}
        </dd>
      </div>
      {(Object.entries(stageLabels) as [Stage, string][]).map(([key, label]) =>
        key === 'RETRIEVAL' && !stages[key] ? null :
        <div key={key}>
          <dt>{label}</dt>
          <dd><StatusLabels status={stages[key]} /></dd>
        </div>
      )}
    </dl>}</Fetch>
  </section>
}
