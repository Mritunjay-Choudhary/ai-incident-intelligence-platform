import { useState } from 'react'
import { ArrowLeft, ArrowRight, Database, Radio, Server, Workflow as FlowIcon, type LucideIcon } from 'lucide-react'
import { Button } from '../components/ui/button'
import './architecture.css'

type Component = { name: string; role: string; detail: string; icon: LucideIcon }
const components = {
  simulator: { name: 'Payment simulator', role: 'Workload', icon: Server, detail: 'Runs payment requests and controlled faults. Exposes metrics, writes structured logs, and exports OpenTelemetry spans.' },
  prometheus: { name: 'Prometheus', role: 'Metrics store', icon: Database, detail: 'Scrapes test payment metrics, evaluates sustained error, latency and scrape-failure rules, and supplies metrics for evidence and recovery checks.' },
  alertmanager: { name: 'Alertmanager', role: 'Alert routing', icon: Radio, detail: 'Groups firing and resolved rule notifications and sends them to ingestion with a dedicated bearer credential.' },
  ingestion: { name: 'Ingestion API', role: 'Express service', icon: Server, detail: 'Authenticates and validates the webhook. Persists alerts, current incident state and the initial Outbox row in one transaction.' },
  postgres: { name: 'PostgreSQL', role: 'Durable records', icon: Database, detail: 'Source of truth for incidents, alert events, Outbox, collection claims, evidence snapshots, pipeline stages, recommendations and remediation audit history.' },
  dispatch: { name: 'Outbox dispatcher', role: 'Worker process', icon: FlowIcon, detail: 'Claims committed Outbox rows and publishes a deterministic job. PostgreSQL records durable attempts and also controls recovery after queue loss.' },
  redis: { name: 'Redis / BullMQ', role: 'Job delivery', icon: Database, detail: 'Delivers context jobs and tracks their queue state. PostgreSQL keeps the attempt budget and collection state across Redis outages.' },
  collector: { name: 'Context processor', role: 'Worker process', icon: FlowIcon, detail: 'Queries Prometheus, Loki and Jaeger in parallel for one fixed window. Persists usable evidence and records gaps by source.' },
  alloy: { name: 'Grafana Alloy', role: 'Log routing', icon: Radio, detail: 'Receives simulator container logs over Docker syslog, labels them and forwards them to Loki.' },
  loki: { name: 'Loki', role: 'Log store', icon: Database, detail: 'Holds structured logs separate from incident state. The worker stores bounded extracts in PostgreSQL.' },
  jaeger: { name: 'Jaeger', role: 'Trace store', icon: Database, detail: 'Receives simulator spans through OTLP and provides trace evidence to the context processor.' },
  pipeline: { name: 'Pipeline processor', role: 'Worker process', icon: FlowIcon, detail: 'Claims downstream stages from PostgreSQL for deterministic analysis, validated RCA and policy-bound recommendations. Automatic provider calls are opt-in.' },
  provider: { name: 'Gemini / RCA provider', role: 'Optional external service', icon: Server, detail: 'The private worker sends projected evidence and, for similar matches, a bounded historical comparison. The worker validates output against current citations. Exact reuse skips this call.' },
  memory: { name: 'Incident memory', role: 'PostgreSQL + pgvector', icon: Database, detail: 'Holds verified recoveries and their source links. Fingerprints, full-text scores and cosine similarity rank candidates. A separate evidence and policy check determines whether reuse is safe.' },
  encoder: { name: 'Local MiniLM', role: 'Private host', icon: FlowIcon, detail: 'Transformers.js converts a sanitized symptom into a 384-dimensional vector. A leased job can retry independently of recovery. If the model is missing, fingerprint and text search remain available.' },
  workspace: { name: 'Connected dashboard', role: 'Private workspace', icon: Server, detail: 'Uses the same-origin proxy to read incident evidence and lets authenticated users act according to their assigned roles.' },
  remediation: { name: 'Remediation service', role: 'Ingestion process', icon: Server, detail: 'Binds a separate approval to the reviewed plan and revision. Dispatches a guarded simulator action and records the outcome or uncertainty in PostgreSQL.' },
} satisfies Record<string, Component>

type Node = keyof typeof components
type Edge = readonly [from: Node, label: string, to: Node]
const views = [
  {
    label: 'Detect',
    edges: [
      ['simulator', 'Metrics scraped by', 'prometheus'],
      ['prometheus', 'Rule notification', 'alertmanager'],
      ['alertmanager', 'Authenticated webhook', 'ingestion'],
      ['ingestion', 'Atomic incident + Outbox', 'postgres'],
    ],
  },
  {
    label: 'Collect',
    edges: [
      ['postgres', 'Committed Outbox', 'dispatch'],
      ['dispatch', 'Enqueue', 'redis'],
      ['redis', 'Context job', 'collector'],
      ['simulator', 'Container logs', 'alloy'],
      ['alloy', 'Labeled logs', 'loki'],
      ['simulator', 'OTLP spans', 'jaeger'],
      ['collector', 'Query metrics', 'prometheus'],
      ['collector', 'Query logs', 'loki'],
      ['collector', 'Query traces', 'jaeger'],
      ['collector', 'Commit evidence', 'postgres'],
    ],
  },
  {
    label: 'Memory',
    edges: [
      ['remediation', 'Verified recovery', 'memory'],
      ['memory', 'Embedding job', 'encoder'],
      ['encoder', 'Store vector', 'memory'],
      ['pipeline', 'Current symptoms', 'memory'],
      ['memory', 'Ranked candidate', 'pipeline'],
      ['pipeline', 'Decision + next stage', 'postgres'],
      ['pipeline', 'Fresh or assisted RCA', 'provider'],
    ],
  },
  {
    label: 'Respond',
    edges: [
      ['postgres', 'Due stages', 'pipeline'],
      ['pipeline', 'Opt-in RCA request', 'provider'],
      ['pipeline', 'Results + successors', 'postgres'],
      ['workspace', 'Proxy reads', 'ingestion'],
      ['workspace', 'Authorized review + actions', 'remediation'],
      ['remediation', 'Guarded fault disable', 'simulator'],
      ['remediation', 'Check post-action metrics', 'prometheus'],
      ['remediation', 'Append audit', 'postgres'],
    ],
  },
] as const satisfies readonly { label: string; edges: readonly Edge[] }[]

export function Architecture() {
  const [view, setView] = useState(0)
  const [selected, select] = useState<Node>('simulator')
  const component = components[selected]

  function node(id: Node) {
    const { name, icon: Icon } = components[id]
    return <button className="arch-node" aria-pressed={id === selected} onClick={() => select(id)}>
      <Icon size={15} aria-hidden="true" /><span>{name}</span>
    </button>
  }

  return <section id="architecture" className="showcase-section" aria-labelledby="architecture-heading">
    <header className="showcase-section-header">
      <h2 id="architecture-heading">System architecture</h2>
      <p>Explore how alerts move through the private stack and where each kind of state lives.</p>
    </header>
    <div className="panel arch-frame">
      <div className="arch-boundary">
        <div><strong>Public portfolio</strong><span>Vercel static assets <ArrowRight size={15} aria-hidden="true" /> Browser</span></div>
        <p>Bundled test data and replay state stay in the browser. The private stack below has a separate entry point.</p>
      </div>
      <div className="arch-private">
        <div className="arch-toolbar">
          <h3>Private system</h3>
          <div role="group" aria-label="Architecture flow">
            {views.map(({ label, edges }, index) => <Button key={label} size="sm"
              variant={view === index ? 'default' : 'outline'} aria-pressed={view === index}
              onClick={() => { setView(index); select(edges[0][0]) }}>{label}</Button>)}
          </div>
        </div>
        <div className="arch-layout">
          <ul className="arch-edges" aria-label={views[view].label + ' data flow'}>
            {views[view].edges.map(([from, label, to]) => <li key={from + label + to}>
              {node(from)}
              <span className="arch-edge">{label}<ArrowRight size={15} aria-hidden="true" /></span>
              {node(to)}
            </li>)}
          </ul>
          <div className="arch-inspector" aria-live="polite">
            <span className="arch-kind">{component.role}</span>
            <h3>{component.name}</h3>
            <p>{component.detail}</p>
          </div>
        </div>
      </div>
    </div>
  </section>
}

const workflow = [
  { title: 'Alert detection', actor: 'Prometheus + Alertmanager', detail: 'Payment requests emit metrics. Sustained 5xx rate or slow P95 latency can fire a rule. Alertmanager groups firing and resolved notifications.' },
  { title: 'Ingestion', actor: 'Express + PostgreSQL', detail: 'An authenticated webhook validates the payload. Stable alert identity and lifecycle ordering keep stale or duplicate notifications from reverting current state.' },
  { title: 'Outbox', actor: 'PostgreSQL', detail: 'The first eligible collection is recorded with the incident in one transaction. A leased dispatcher claims the durable record and publishes outside that transaction.' },
  { title: 'BullMQ', actor: 'Redis + context worker', detail: 'A deterministic job ID binds delivery to the collection. A retry after an unconfirmed publish reuses that ID. The reconciler repairs delivery only after confirming the job is absent.' },
  { title: 'Evidence collection', actor: 'Context worker + telemetry stores', detail: 'Prometheus metrics, Loki logs and Jaeger traces are gathered for one reserved window. Independent source failures preserve usable partial evidence.' },
  { title: 'Analysis', actor: 'Pipeline worker + optional retrieval', detail: 'Rules turn stored observations into findings. When enabled, a retrieval stage compares fingerprints, full text and vectors. PostgreSQL saves the decision and schedules RCA together.' },
  { title: 'RCA', actor: 'Pipeline worker + optional provider', detail: 'Revalidated exact matches get a new assessment without a provider call. Similar cases add sanitized history to the prompt. No match or a failed search uses fresh RCA. Provider calls reserve quota, and citations must resolve to current evidence.' },
  { title: 'Recommendation', actor: 'Versioned policy + catalog', detail: 'A persisted RCA feeds the policy engine, which ranks investigations and may surface an eligible simulator correction for human review.' },
  { title: 'Approval', actor: 'Operator + separate approver', detail: 'An operator requests a correction. A different approver reviews the exact plan and fault revision, then records an approval with an expiry.' },
  { title: 'Execution', actor: 'Remediation service + simulator', detail: 'A separate operator confirmation rechecks eligibility and reserves the target before attempting the scoped fault disable. A missing acknowledgement can leave the outcome uncertain.' },
  { title: 'Recovery', actor: 'Simulator + Prometheus + audit', detail: 'Reconciliation checks the receipt and verifies recovery under traffic. With memory enabled, the worker records an eligible recovery and queues a separate local embedding job. An uncertain change or an ongoing symptom cannot create a trusted case.' },
]

export function Workflow() {
  const [step, setStep] = useState(0)
  const item = workflow[step]

  return <section id="workflow" className="showcase-section" aria-labelledby="workflow-heading">
    <header className="showcase-section-header">
      <h2 id="workflow-heading">Backend workflow</h2>
      <p>Follow one eligible incident from detection to an audited recovery observation.</p>
    </header>
    <div className="panel flow-layout">
      <ol className="flow-steps" aria-label="Workflow steps">
        {workflow.map(({ title }, index) => <li key={title}>
          <button className="flow-step" aria-current={step === index ? 'step' : undefined} onClick={() => setStep(index)}>
            <span aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>{title}
          </button>
        </li>)}
      </ol>
      <div className="flow-detail">
        <div aria-live="polite">
          <span className="arch-kind">Step {step + 1} of {workflow.length}</span>
          <h3>{item.title}</h3>
          <p className="flow-actor">{item.actor}</p>
          <p>{item.detail}</p>
        </div>
        <div className="flow-controls">
          <Button variant="outline" size="sm" disabled={step === 0} onClick={() => setStep(step - 1)}>
            <ArrowLeft aria-hidden="true" /> Previous step
          </Button>
          <Button variant="outline" size="sm" disabled={step === workflow.length - 1} onClick={() => setStep(step + 1)}>
            Next step <ArrowRight aria-hidden="true" />
          </Button>
        </div>
      </div>
    </div>
  </section>
}
