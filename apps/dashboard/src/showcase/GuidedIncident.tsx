import { useState } from 'react'
import { ArrowLeft, ArrowRight, ArrowUpRight } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useApi, type Incident, type Page } from '../api'
import { Button } from '../components/ui/button'
import { featuredIncidents } from '../demo/data'
import { Replay } from '../demo/Replay'
import type { Execution, Plan } from '../History'
import { Badge, Empty, Result } from '../shared'

const [errorCase, latencyCase, partialCase] = featuredIncidents
const base = '/incidents/' + errorCase.id
const byIncident = '?incidentId=' + errorCase.id

function EvidenceLink({ tab, children }: { tab: string; children: string }) {
  return <Link className="action-link" to={base + '/' + tab}>{children} <ArrowUpRight size={15} /></Link>
}

function Detect() {
  const alerts = useApi<Page<{ id: string; alertName: string }>>(base + '/alerts')
  return <Result query={alerts}>{data => <>
    <p>Failed simulator payments raised the HTTP 5xx rate. Prometheus evaluated the threshold and Alertmanager delivered a firing notification to Signal.</p>
    {data.items.map(alert => <code key={alert.id} className="guide-record">{alert.alertName}</code>)}
    <EvidenceLink tab="alerts">Open the linked alert</EvidenceLink>
  </>}</Result>
}

function MockReport({ id }: { id: string }) {
  const report = useApi<{ result: { assessment: string; summary: string } | null }>(base + '/reports/' + id)
  return <Result query={report}>{({ result }) => result
    ? <div className="guide-record"><strong>{result.assessment}</strong><p>{result.summary}</p></div>
    : <Empty>No assessment in this test record.</Empty>}</Result>
}

function Investigate() {
  const reports = useApi<Page<{ id: string }>>(base + '/reports')
  return <>
    <p>The worker collected metrics, logs and traces for a shared time window. The curated RCA output points back to evidence in the dashboard.</p>
    <Result query={reports}>{({ items }) => items[0] ? <MockReport id={items[0].id} /> : <Empty>No report in this test record.</Empty>}</Result>
    <div className="guide-links">
      <EvidenceLink tab="analysis">Inspect RCA citations</EvidenceLink>
      <EvidenceLink tab="metrics">View the metric series</EvidenceLink>
      <EvidenceLink tab="traces">Inspect a payment trace</EvidenceLink>
    </div>
  </>
}

function Respond() {
  const plans = useApi<Page<Plan>>('/plans' + byIncident)
  return <>
    <Result query={plans}>{({ items }) => items[0] && (
      <p>The example plan proposes disabling the simulator’s error fault. The private workflow requires independent approval and separate execution. <EvidenceLink tab="remediation">View the plan</EvidenceLink></p>
    )}</Result>
    <Replay />
  </>
}

function Recover() {
  const timeline = useApi<Page<{ type: string; description: string }>>(base + '/timeline')
  const execution = useApi<Page<Execution>>('/executions' + byIncident)
  return <>
    <p>In the isolated test, recovery required post-action payment traffic and a full observation window.</p>
    <Result query={timeline}>{({ items }) => {
      const observation = items.find(item => item.type === 'RECOVERY_OBSERVED')
      return observation ? <p className="guide-record">{observation.description}</p> : <Empty>No recovery observation.</Empty>
    }}</Result>
    <div className="guide-links">
      <EvidenceLink tab="metrics">Compare before and after</EvidenceLink>
      <Result query={execution}>{({ items }) => items[0] && (
        <Link className="action-link" to={'/audit?executionId=' + items[0].id}>Read the recorded audit <ArrowUpRight size={15} /></Link>
      )}</Result>
    </div>
  </>
}

const stops = [
  { name: 'Detect', heading: 'A checkout alert fires', provenance: 'Recorded test evidence', View: Detect },
  { name: 'Investigate', heading: 'Follow the evidence', provenance: 'Curated evidence + mocked RCA', View: Investigate },
  { name: 'Respond', heading: 'Approve and execute', provenance: 'Browser-only simulation', View: Respond },
  { name: 'Verify', heading: 'Check recovery against traffic', provenance: 'Recorded test outcome', View: Recover },
]

export function GuidedIncident() {
  const [current, select] = useState(0)
  const incident = useApi<Incident>(base)
  const { heading, provenance, View } = stops[current]
  return <section className="showcase-section guide" id="replay" aria-labelledby="guided-heading">
    <header className="showcase-section-header">
      <h2 id="guided-heading">Guided incident replay</h2>
      <p>Follow a checkout case reconstructed from isolated tests, from the first alert to the recovery check.</p>
    </header>
    <div className="panel guide-panel">
      <div className="guide-incident">
        <Result query={incident}>{data => <>
          <strong>{data.title}</strong>
          <Badge value={data.severity} />
          <Badge value={data.status} />
        </>}</Result>
      </div>
      <div className="guide-steps" role="group" aria-label="Incident replay steps">
        {stops.map(({ name }, index) => <button key={name} type="button"
          aria-current={index === current ? 'step' : undefined}
          onClick={() => select(index)}>
          <span aria-hidden="true">{index + 1}</span>{name}
        </button>)}
      </div>
      <h3 aria-live="polite" className="guide-heading">{heading}</h3>
      <div className="guide-detail" key={current}>
        <span className="guide-provenance">{provenance}</span>
        <View />
      </div>
      <div className="guide-controls">
        <Button type="button" variant="outline" disabled={current === 0} onClick={() => select(current - 1)}>
          <ArrowLeft size={16} /> Previous step
        </Button>
        {current < stops.length - 1
          ? <Button type="button" onClick={() => select(current + 1)}>Next step <ArrowRight size={16} /></Button>
          : <Button type="button" variant="outline" onClick={() => select(0)}>Restart guide</Button>}
      </div>
    </div>
    <div className="guide-links">
      {[latencyCase, partialCase].map(({ id, label, tab }) => (
        <Link key={id} className="action-link" to={'/incidents/' + id + '/' + tab}>{label} <ArrowUpRight size={15} /></Link>
      ))}
    </div>
  </section>
}
