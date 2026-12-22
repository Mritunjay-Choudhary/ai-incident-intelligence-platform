import { useState } from 'react'
import { Button } from '../components/ui/button'

const steps = [
  { action: 'Simulate request', event: 'REQUESTED', detail: 'A demo operator requested the HTTP error fault disable.' },
  { action: 'Simulate approval', event: 'APPROVED', detail: 'A separate demo approver reviewed and approved the request.' },
  { action: 'Simulate execution', event: 'APPLIED', detail: 'The replay marked the simulated fault disable as applied.' },
  { action: 'Simulate recovery check', event: 'RECONCILED', detail: 'The replay marked the HTTP error rate as below threshold.' },
]

export function Replay() {
  const [step, setStep] = useState(0)
  const next = steps[step]
  return (
    <section className="panel stack" aria-labelledby="replay-heading">
      <h2 id="replay-heading">Simulated remediation replay</h2>
      <p className="muted">Walk through the HTTP error response in this browser. Replay events are temporary and separate from the test audit records.</p>
      <div className="flex flex-wrap gap-2">
        {next && <Button onClick={() => setStep(step + 1)}>{next.action}</Button>}
        <Button variant="outline" disabled={step === 0} onClick={() => setStep(0)}>Reset replay</Button>
      </div>
      <div aria-live="polite">
        {step ? <ol className="stack">
          {steps.slice(0, step).map(({ event, detail }) => (
            <li key={event}><strong>{event}</strong> · {detail}</li>
          ))}
        </ol> : <p className="muted">Ready to simulate a request.</p>}
        {!next && <p className="font-medium">Replay complete</p>}
      </div>
    </section>
  )
}
