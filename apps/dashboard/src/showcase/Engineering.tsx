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
  {
    icon: Database,
    title: 'Memory eligibility',
    summary: 'A familiar symptom still needs independent confirmation.',
    details: 'A stored case requires confirmed execution and a full recovery window with traffic. Signal excludes incompatible and invalidated cases before ranking and rechecks eligibility before use. Replacing a worker after provider dispatch preserves the original request identity.',
  },
  {
    icon: ShieldCheck,
    title: 'Untrusted history',
    summary: 'Historical context has no citation IDs or authority to execute.',
    details: 'The assisted prompt includes a metric name, before and after values, traffic count and fixed recovery labels. It excludes historical instructions and approvals. The worker discards the comparison if it would displace a current observation.',
  },
]

// Local measurements from docs/acceptance/milestone-24-4.md.
const verifiedResults = [
  { value: '24/24', label: 'Correct retrieval decisions', note: 'Four exact matches, ten similar matches and all ten required abstentions. All eight paraphrases found the expected case.' },
  { value: '0/20', label: 'Unsafe exact matches', note: 'None of the ineligible scenarios qualified for reuse. The verified recurrence needed zero mock LLM calls.' },
  { value: '1.13 s', label: 'Median local retrieval', note: 'The 95th percentile was 1.26 s across 24 searches. Sixteen included local inference and eight abstained before inference.' },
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
        <p>Milestone 24.4 · A local evaluation with PostgreSQL, pgvector and MiniLM. The corpus held one verified payment error case and one latency case.</p>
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
          <p>All 265 ingestion tests passed on disposable PostgreSQL. Checks included worker lease loss, interrupted writes, misleading similarity, stale policies, historical prompt injection, invalidation after approval and uncertain dispatch.</p>
          <h3>Milestone 24.6 · Simulator acceptance</h3>
          <p>Real payment traffic, metrics, logs and traces confirmed recovery in an isolated simulator. A repeat latency spike with a matching trace required zero mock provider calls and a new approval. Slow traces without a metric increase triggered one assisted call.</p>
        </div>
        <div>
          <h3>Outstanding limitations</h3>
          <ul>
            <li>The 24.4 evaluation used two symptom families with mocked telemetry and simulator responses. Production accuracy, latency and cost remain unmeasured.</li>
            <li>The public replay uses bundled examples. It has no connection to the private incident database.</li>
            <li>Final live Gemini evaluation is deferred. The portfolio uses mocked RCA, curated test records and reconstructed samples.</li>
            <li>The first capture fixes the evidence window, so late telemetry can be absent. A simulator restart can erase the receipt needed to confirm an uncertain execution.</li>
          </ul>
        </div>
      </div>
    </section>
  )
}
