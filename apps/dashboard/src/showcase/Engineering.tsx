import { Database, Fingerprint, ShieldCheck, Workflow } from 'lucide-react'
import './engineering.css'

const safeguards = [
  {
    icon: Database,
    title: 'Transactions & idempotency',
    summary: 'Incident state and work to collect evidence commit together.',
    details: 'An Outbox row is written in the same PostgreSQL transaction as the incident. A stable BullMQ job ID and unique collection ID let repeated delivery reuse the snapshot. Alert history stays append-only. Each downstream stage commits its result and schedules its successor in one transaction.',
  },
  {
    icon: Fingerprint,
    title: 'Concurrency & fencing',
    summary: 'Workers need a current lease to publish results.',
    details: 'Competing workers claim rows under database locks. Before writes, PostgreSQL checks the claim token and lease expiry, so a worker whose lease expired cannot overwrite a newer result. A unique reservation also limits competing executions against the simulator.',
  },
  {
    icon: Workflow,
    title: 'Retries, partial failure & uncertainty',
    summary: 'A failed source can be retried while other evidence remains available.',
    details: 'Collection keeps a fixed time window, preserves completed sources and retries transient errors within a durable budget. An expired provider dispatch can remain uncertain. A simulator timeout is reconciled by checking its receipt and revision without repeating the write.',
  },
  {
    icon: ShieldCheck,
    title: 'RBAC & auditability',
    summary: 'A separate reviewer approves the operator’s proposed action.',
    details: 'Viewers can read, operators request and explicitly confirm execution, and independent approvers review or reject the request. Approval binds the exact plan, target revision and expiry. State transitions and append-only audit events commit together.',
  },
]

// Documented baselines from PROJECT_PROGRESS.md for milestones 22.2.6 and 23.1.
const verifiedResults = [
  { value: '22.862 s', label: 'Outbox to recommendations', note: 'Isolated Compose smoke test using an offline RCA fixture.' },
  { value: '240', label: 'Ingestion tests passed', note: 'Vercel-only demo milestone. One optional legacy PostgreSQL smoke test was skipped.' },
  { value: '50', label: 'Dashboard tests passed', note: 'Vercel-only demo milestone. Both production builds and Chrome suites also passed.' },
]

export function Engineering() {
  return (
    <section id="engineering" className="showcase-section" aria-labelledby="engineering-title">
      <header className="showcase-section-header">
        <h2 id="engineering-title">Engineering &amp; reliability</h2>
        <p>How Signal keeps evidence intact and makes response decisions traceable.</p>
      </header>
      <div className="engineering-grid">
        {safeguards.map(({ icon: Icon, title, summary, details }) => (
          <article className="panel engineering-card" key={title}>
            <Icon className="engineering-icon" size={22} aria-hidden="true" />
            <h3>{title}</h3>
            <p>{summary}</p>
            <details>
              <summary>Implementation details<span className="sr-only"> for {title}</span></summary>
              <p>{details}</p>
            </details>
          </article>
        ))}
      </div>
    </section>
  )
}

export function Verification() {
  return (
    <section id="verification" className="showcase-section" aria-labelledby="verification-title">
      <header className="showcase-section-header">
        <h2 id="verification-title">Verification</h2>
        <p>Documented results from earlier milestones in controlled environments.</p>
      </header>
      <dl className="engineering-results">
        {verifiedResults.map(({ value, label, note }) => (
          <div className="panel engineering-result" key={label}>
            <dt>{label}</dt>
            <dd>
              <strong>{value}</strong>
              <span>{note}</span>
            </dd>
          </div>
        ))}
      </dl>
      <div className="engineering-verification-notes">
        <div>
          <h3>Failure cases exercised</h3>
          <p>Eight native reliability scenarios covered Redis outages, lost acknowledgements, worker crashes, PostgreSQL interruption and bounded retries. Browser checks exercised independent approval, uncertain execution and receipt reconciliation.</p>
        </div>
        <div>
          <h3>Outstanding limitations</h3>
          <ul>
            <li>Hosted Vercel behavior remains unverified.</li>
            <li>Final live Gemini evaluation is deferred. The portfolio uses mocked RCA, curated test records and reconstructed samples.</li>
            <li>The first capture fixes the evidence window, so late telemetry can be absent. A simulator restart can erase the receipt needed to confirm an uncertain execution.</li>
          </ul>
        </div>
      </div>
    </section>
  )
}
