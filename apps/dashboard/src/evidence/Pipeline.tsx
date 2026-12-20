import { Fetch } from './Reference'

const stageLabels = {
  ANALYSIS: 'Evidence analysis',
  RCA: 'RCA generation',
  RECOMMENDATION: 'Remediation recommendation',
} as const
type Stage = keyof typeof stageLabels

const stateLabels = {
  NOT_SCHEDULED: 'Not scheduled',
  PENDING: 'Pending',
  QUEUED: 'Queued',
  PROCESSING: 'Processing',
  COMPLETED: 'Completed',
  FAILED: 'Failed',
  QUOTA_DEFERRED: 'Quota deferred',
  UNCERTAIN: 'Uncertain',
  SKIPPED: 'Skipped',
  RECORDED: 'Snapshot recorded',
} as const
type State = keyof typeof stateLabels

type Status = {
  context: { state: State; outcome: 'COMPLETE' | 'PARTIAL' | 'FAILED' | null }
  stages: Partial<Record<Stage, { state: State; availableAt: string | null }>>
}

function StateLabel({ state = 'NOT_SCHEDULED' }: { state?: State }) {
  return <span className="badge" data-status={state}>{stateLabels[state]}</span>
}

export function Pipeline({ path }: { path: string }) {
  return <section className="panel ev-stack" aria-label="Incident intelligence pipeline">
    <h2>Incident intelligence pipeline</h2>
    <Fetch<Status> path={path} poll>{({ context, stages }) => <dl className="ev-pipeline">
      <div>
        <dt>Evidence collection</dt>
        <dd><StateLabel state={context.state} />
          {context.outcome === 'PARTIAL' && <span className="muted">Partial evidence</span>}
          {context.state === 'RECORDED' && context.outcome === 'FAILED' && <span className="muted">Collection failed</span>}
        </dd>
      </div>
      {(Object.entries(stageLabels) as [Stage, string][]).map(([key, label]) => {
        const stage = stages[key]
        const retryAt = stage?.state === 'QUOTA_DEFERRED' ? stage.availableAt : null
        return <div key={key}>
          <dt>{label}</dt>
          <dd><StateLabel state={stage?.state} />
            {retryAt && <span className="muted">Retry eligible <time dateTime={retryAt}>{new Date(retryAt).toLocaleString()}</time></span>}
          </dd>
        </div>
      })}
    </dl>}</Fetch>
  </section>
}
