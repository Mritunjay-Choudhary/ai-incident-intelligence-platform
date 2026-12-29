import { lazy, Suspense, useEffect, useState } from 'react'
import { Link, NavLink, Route, Routes, useLocation } from 'react-router-dom'
import { useIsFetching, useQueryClient } from '@tanstack/react-query'
import { Dialog } from 'radix-ui'
import {
  Activity,
  BookOpenCheck,
  ChevronRight,
  CirclePlay,
  ClipboardList,
  Library,
  LayoutGrid,
  Menu,
  Moon,
  RadioTower,
  RefreshCw,
  Sun,
  X,
} from 'lucide-react'
import { Button } from './components/ui/button'
import { Overview, Explorer, Detail } from './Incidents'
import { History } from './History'
import { MemoryLibrary } from './Memory'
import { Account, useSession } from './Session'
import { Review } from './Review'
import { demoMode } from './api'

const overviewPath = demoMode ? '/dashboard' : '/'
const Showcase = import.meta.env.MODE === 'demo' ? lazy(() => import('./showcase/Showcase')) : null
const sections = [
  { to: overviewPath, name: 'Overview', icon: LayoutGrid },
  { to: '/incidents', name: 'Incidents', icon: RadioTower },
  { to: '/memory', name: 'Incident Memory', icon: Library },
  { to: '/plans', name: 'Remediation', icon: ClipboardList },
  { to: '/executions', name: 'Executions', icon: CirclePlay },
  { to: '/audit', name: 'Audit history', icon: BookOpenCheck },
]

function Sidebar({ close }: { close?: () => void }) {
  const { user, mutationsEnabled } = useSession()
  return (
    <div className="rail">
      <Link to={overviewPath} className="brand" onClick={close}>
        <Activity size={34} strokeWidth={2.5} />
        Signal
      </Link>
      <nav aria-label="Main">
        {sections.map(({ to, name, icon: Icon }, i) => (
          <div key={to}>
            {(i === 0 || i === 3) && (
              <div className="nav-label">{i === 0 ? 'Monitoring' : 'Response'}</div>
            )}
            <NavLink end={i === 0} onClick={close} to={to}>
              <Icon size={18} />
              {name}
              {mutationsEnabled && user?.role === 'approver' && to === '/executions' && (
                <span className="text-xs ml-auto">Review</span>
              )}
            </NavLink>
          </div>
        ))}
      </nav>
      <Account />
    </div>
  )
}

function MobileMenu() {
  const [open, setOpen] = useState(false)
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <Button size="icon" variant="ghost" aria-label="Open navigation" className="lg:hidden">
          <Menu />
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-30 bg-black/50" />
        <Dialog.Content aria-describedby={undefined} className="fixed inset-y-0 left-0 z-40 w-60">
          <Dialog.Title className="sr-only">Navigation</Dialog.Title>
          <Sidebar close={() => setOpen(false)} />
          <Dialog.Close aria-label="Close navigation" className="absolute top-6 right-3 text-white p-2">
            <X size={18} />
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function Refresh() {
  const client = useQueryClient()
  const busy = useIsFetching() > 0
  const [updated, setUpdated] = useState(0)
  const { pathname, search } = useLocation()
  useEffect(() => {
    function sync() {
      const active = client.getQueryCache().findAll({ type: 'active' })
      const timestamps = active.map((q) => q.state.dataUpdatedAt).filter(Boolean)
      setUpdated(timestamps.length ? Math.min(...timestamps) : 0)
    }
    sync()
    return client.getQueryCache().subscribe(sync)
  }, [client, pathname, search])
  return (
    <>
      <span className="muted text-xs hidden min-[380px]:block" aria-live="polite"
        title="Oldest successful update among the visible records">
        {busy ? 'Updating…' : updated ? <><span className="hidden sm:inline">Last update </span>{new Date(updated).toLocaleTimeString()}</> : ''}
      </span>
      <Button
        variant="outline"
        size="sm"
        aria-label="Refresh"
        disabled={busy}
        onClick={() => client.refetchQueries({ type: 'active' }, { cancelRefetch: false })}
      >
        <RefreshCw className={busy ? 'animate-spin' : ''} />
        <span className="hidden sm:block">Refresh</span>
      </Button>
    </>
  )
}

export function App() {
  const { user } = useSession()
  const { pathname } = useLocation()
  const [dark, setDark] = useState(() => localStorage.getItem('theme') === 'dark')
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
    localStorage.setItem('theme', dark ? 'dark' : 'light')
  }, [dark])
  useEffect(() => {
    if (demoMode && !window.location.hash && document.scrollingElement) document.scrollingElement.scrollTop = 0
  }, [pathname])
  const themeControl = <Button
    size="icon"
    variant="ghost"
    onClick={() => setDark(!dark)}
    aria-label={'Switch to ' + (dark ? 'light' : 'dark') + ' mode'}
  >
    {dark ? <Sun /> : <Moon />}
  </Button>
  if (Showcase && pathname === '/') return <Suspense fallback={<main role="status">Loading project…</main>}>
    <Showcase themeControl={themeControl} />
  </Suspense>

  const section = sections.find((s) => pathname === s.to || pathname.startsWith(s.to + '/'))
  return (
    <>
      <aside className="fixed inset-y-0 w-56 hidden lg:block">
        <Sidebar />
      </aside>
      <div className="lg:ml-56">
        <header className="topbar">
          <MobileMenu />
          {demoMode ? <span className="muted">Portfolio demo</span>
            : <span className="hidden md:block muted">Workspace</span>}
          <ChevronRight size={14} className="hidden md:block muted" />
          <span className="font-medium mr-auto">{section?.name}</span>
          {demoMode ? <Link className="action-link" to="/">Project</Link> : <Refresh />}
          {themeControl}
        </header>
        <main key={pathname}>
          <Routes>
            <Route path={overviewPath} element={<Overview />} />
            <Route path="/incidents" element={<Explorer />} />
            <Route path="/memory" element={<MemoryLibrary />} />
            <Route path="/incidents/:id/:tab?" element={<Detail />} />
            {import.meta.env.MODE !== 'demo' && user && <Route path="/executions/:id" element={<Review />} />}
            {(['plans', 'executions', 'audit'] as const).map((view) => (
              <Route key={view} path={'/' + view} element={<History view={view} />} />
            ))}
            <Route path="*" element={<Link to={overviewPath}>Page unavailable · Return to overview</Link>} />
          </Routes>
        </main>
      </div>
    </>
  )
}
