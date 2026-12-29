import { useEffect, type ReactNode } from 'react'
import {
  Activity, ArrowRight, ArrowUpRight, BookOpenCheck, CircleCheck, ClipboardCheck,
  GitBranch, RadioTower, ScanLine, Workflow as WorkflowIcon,
} from 'lucide-react'
import { Link } from 'react-router-dom'
import { Button } from '../components/ui/button'
import { Architecture, Workflow } from './Architecture'
import { Engineering, Verification } from './Engineering'
import { GuidedIncident } from './GuidedIncident'
import { MemoryReplay } from './MemoryReplay'
import './showcase.css'

const links = [
  ['architecture', 'Architecture'],
  ['workflow', 'Workflow'],
  ['replay', 'Replay'],
  ['memory-replay', 'Memory'],
  ['verification', 'Verification'],
]

const milestones = [
  { icon: RadioTower, title: 'Detect', description: 'An HTTP 5xx alert opens a checkout incident.' },
  { icon: ScanLine, title: 'Investigate', description: 'Metrics, logs and traces share one evidence window.' },
  { icon: ClipboardCheck, title: 'Approve', description: 'An independent reviewer authorizes the scoped change.' },
  { icon: CircleCheck, title: 'Verify', description: 'Recovery under traffic qualifies the case for memory.' },
]

const capabilities = [
  { icon: ScanLine, title: 'Collect context', description: 'Group alert deliveries and collect metrics, logs and traces around the incident.' },
  { icon: WorkflowIcon, title: 'Compare prior incidents', description: 'Search verified recoveries, then check each explanation against fresh metrics, logs and traces.' },
  { icon: BookOpenCheck, title: 'Control remediation', description: 'Require approval, verify recovery and preserve an audit trail for simulator changes.' },
]

const stack = [
  ['Application', 'React, TypeScript, Vite, Node.js, Express'],
  ['Processing & storage', 'BullMQ, Redis, PostgreSQL with pgvector, Prisma'],
  ['Incident memory', 'Transformers.js, MiniLM, ONNX Runtime, PostgreSQL full-text search'],
  ['Observability', 'Prometheus, Alertmanager, Alloy, Loki, Jaeger, OpenTelemetry'],
  ['Runtime', 'Docker Compose for private operation, Vercel for the static demo'],
]

function LandingHeader({ themeControl }: { themeControl: ReactNode }) {
  return <header className="showcase-bar">
    <div className="showcase-wrap showcase-bar-inner">
      <a className="showcase-brand" href="#top" aria-label="Signal project home"><Activity size={23} /> Signal</a>
      <nav className="showcase-nav" aria-label="Project sections">
        {links.map(([id, label]) => <a key={id} href={'#' + id}>{label}</a>)}
      </nav>
      {themeControl}
    </div>
  </header>
}

export default function Showcase({ themeControl }: { themeControl: ReactNode }) {
  const repositoryUrl = import.meta.env.DEMO_GITHUB_REPOSITORY_URL
  useEffect(() => {
    const section = document.getElementById(window.location.hash.slice(1))
    section?.scrollIntoView()
  }, [])
  return <div className="showcase" id="top">
    <a className="showcase-skip" href="#project-content">Skip to project content</a>
    <LandingHeader themeControl={themeControl} />
    <main className="showcase-wrap showcase-main" id="project-content">
      <section className="showcase-hero" aria-labelledby="project-heading">
        <div className="showcase-intro">
          <span className="showcase-label">Incident intelligence & response</span>
          <h1 id="project-heading">From alert to<br className="showcase-title-break" /> verified recovery.</h1>
          <p>When checkout fails again, what can the team safely reuse? Signal compares current evidence with verified recoveries. Each new action still needs independent human approval.</p>
          <div className="showcase-actions">
            <Button asChild className="h-11 px-4"><Link to="/dashboard">Open dashboard <ArrowRight size={18} /></Link></Button>
            {repositoryUrl && <Button asChild className="h-11 px-4" variant="outline">
              <a href={repositoryUrl} target="_blank" rel="noreferrer"><GitBranch size={17} /> GitHub <ArrowUpRight size={15} /></a>
            </Button>}
            <a className="action-link" href="#replay">Start guided replay</a>
            <a className="action-link" href="#memory-replay">Compare repeat incidents</a>
          </div>
        </div>
        <div className="showcase-hero-visual">
          <div className="showcase-visual-header">
            <span className="showcase-visual-mark"><Activity size={20} /></span>
            <div><h2>Checkout failure</h2><p>Reconstructed from simulator tests</p></div>
            <span className="showcase-exercise">Test evidence</span>
          </div>
          <ol className="showcase-visual-flow">
            {milestones.map(({ icon: Icon, title, description }) => <li key={title}>
              <span className="showcase-flow-icon"><Icon size={18} /></span>
              <div><strong>{title}</strong><p>{description}</p></div>
            </li>)}
          </ol>
        </div>
      </section>

      <section className="showcase-section showcase-capabilities" aria-labelledby="capabilities-heading">
        <header className="showcase-section-header"><h2 id="capabilities-heading">What Signal does</h2></header>
        <div className="showcase-capability-grid">
          {capabilities.map(({ icon: Icon, title, description }) => (
            <article className="panel showcase-capability" key={title}>
              <Icon size={21} /><h3>{title}</h3><p>{description}</p>
            </article>
          ))}
        </div>
        <details className="panel showcase-stack" open>
          <summary>Technology stack</summary>
          <dl>{stack.map(([name, values]) => <div key={name}><dt>{name}</dt><dd>{values}</dd></div>)}</dl>
        </details>
      </section>

      <Architecture />
      <Workflow />
      <GuidedIncident />
      <MemoryReplay />
      <Engineering />
      <Verification />
    </main>
    <footer className="showcase-footer">
      <div className="showcase-wrap showcase-footer-inner">
        <a className="showcase-brand" href="#top"><Activity size={20} /> Signal</a>
        <p>Portfolio demo with curated synthetic test evidence.</p>
        <Link className="action-link" to="/dashboard">Open dashboard <ArrowRight size={16} /></Link>
      </div>
    </footer>
  </div>
}
