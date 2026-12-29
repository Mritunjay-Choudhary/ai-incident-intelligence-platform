import { useState } from 'react'
import { ArrowRight, ArrowUpRight, RotateCcw } from 'lucide-react'
import { Link } from 'react-router-dom'
import { Button } from '../components/ui/button'

const cases = [
  {
    name: 'First occurrence', observation: 'Payment errors spike', outcome: 'No match', calls: 1,
    current: 'Error logs coincide with a rising 5xx rate. There is no verified precedent for this route.',
    decision: 'Fresh RCA',
    why: 'The provider assesses current evidence. After approval and a simulator correction, traffic confirms recovery. Signal saves the case for comparison.',
  },
  {
    name: 'Recurrence', observation: 'The 5xx pattern returns', outcome: 'Exact match', calls: 0,
    current: 'Fresh metrics breach the same threshold. An independent log confirms an error on the same route within 30 seconds.',
    decision: 'Validated reuse',
    why: 'The policy and prior recovery still check out. Signal builds a new assessment with current citations, skipping the LLM. The cause remains unconfirmed.',
  },
  {
    name: 'Similar symptoms', observation: 'Only logs show errors', outcome: 'Similar match', calls: 1,
    current: 'The logs resemble the first incident, but no current metric confirms the spike. Even high vector similarity cannot fill that gap.',
    decision: 'RAG-assisted RCA',
    why: 'Retrieval-augmented generation (RAG) gives the provider a short comparison of past measurements. Only present observations can support citations.',
  },
  {
    name: 'Novel incident', observation: 'Checkout slows down', outcome: 'No match', calls: 1,
    current: 'The p95 duration rises and a trace shows a slow request. The only prior recovery concerns server errors.',
    decision: 'Fresh RCA',
    why: 'The symptom conflicts with the stored case. Signal excludes it and asks the provider to assess the new evidence alone.',
  },
]

export function MemoryReplay() {
  const [step, select] = useState(0)
  const item = cases[step]
  const last = step === cases.length - 1
  return <section className="showcase-section" id="memory-replay" aria-labelledby="memory-heading">
    <header className="showcase-section-header">
      <h2 id="memory-heading">Incident memory replay</h2>
      <p>Simulated cases · Compare the first checkout failure with three later alerts. This replay runs locally with no provider requests.</p>
    </header>
    <div className="panel guide-panel">
      <div className="guide-steps memory-steps" role="group" aria-label="Memory replay scenarios">
        {cases.map(({ name }, index) => <button type="button" key={name}
          aria-current={index === step ? 'step' : undefined} onClick={() => select(index)}>
          <span aria-hidden="true">{index + 1}</span>{name}
        </button>)}
      </div>
      <div className="memory-decision" aria-live="polite" aria-atomic="true">
        <div><span className="showcase-label">Current evidence</span>
          <h3>{item.observation}</h3><p>{item.current}</p></div>
        <div><span className="showcase-label">{item.outcome}</span>
          <h3>{item.decision}</h3><p>{item.why}</p></div>
        <div className="memory-calls"><strong>{item.calls}</strong>Simulated LLM calls</div>
      </div>
      <p className="guide-record">Each correction requires a new plan, an independent approval and explicit dispatch. A previous approval never carries over.</p>
      <div className="guide-controls">
        <Link className="action-link" to="/memory">Explore incident memory <ArrowUpRight size={15} /></Link>
        <Button onClick={() => select(last ? 0 : step + 1)}>
          {last ? <>Restart comparison <RotateCcw size={16} /></> : <>Next case <ArrowRight size={16} /></>}
        </Button>
      </div>
    </div>
  </section>
}
