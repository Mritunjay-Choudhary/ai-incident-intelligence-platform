import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Activity, Eye, LogOut } from 'lucide-react'
import { Button } from './components/ui/button'
import { post, requestError, useApi } from './api'

interface Session {
  authenticationRequired: boolean
  user: { username: string; role: 'viewer' | 'operator' | 'approver' } | null
  csrfToken: string | null
  mutationsEnabled: boolean
  executionEnabled: boolean
  expiresAt: string | null
}

const signedOut: Session = {
  authenticationRequired: true,
  user: null,
  csrfToken: null,
  mutationsEnabled: false,
  executionEnabled: false,
  expiresAt: null,
}
const SessionContext = createContext<Session>(signedOut)
export const useSession = () => useContext(SessionContext)
const changeKey = 'dashboard-session-change'

export function SessionGate({ children }: { children: ReactNode }) {
  if (import.meta.env.MODE === 'demo') return children
  return <PrivateSessionGate>{children}</PrivateSessionGate>
}

function PrivateSessionGate({ children }: { children: ReactNode }) {
  const client = useQueryClient()
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    // Cookies are shared between tabs. Re-read the server session after an
    // account change rather than transmitting credentials or identity.
    function sync(event: StorageEvent) {
      if (event.key !== changeKey) return
      client.clear()
      setGeneration(previous => previous + 1)
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [client])
  return <SessionBoundary key={generation}>{children}</SessionBoundary>
}

function SessionBoundary({ children }: { children: ReactNode }) {
  const client = useQueryClient()
  const [session, setSession] = useState<Session | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const initial = useApi<Session>('/session', !session)

  useEffect(() => {
    if (initial.data && !session) setSession(initial.data)
  }, [initial.data, session])

  useEffect(() => {
    function end() {
      setSession(signedOut)
      setError('Your session has ended. Sign in again.')
      client.clear()
    }
    window.addEventListener('session-ended', end)
    const timeout = session?.expiresAt
      ? window.setTimeout(end, Math.max(0, Date.parse(session.expiresAt) - Date.now()))
      : undefined
    return () => {
      window.removeEventListener('session-ended', end)
      window.clearTimeout(timeout)
    }
  }, [client, session])

  if (!session) {
    return (
      <main>
        {initial.isError ? (
          <div role="alert" className="error-state">
            {requestError(initial.error, 'Could not verify your session.')}
            <Button variant="outline" onClick={() => initial.refetch()}>Retry</Button>
          </div>
        ) : <p role="status" className="placeholder">Checking access…</p>}
      </main>
    )
  }
  if (!session.authenticationRequired || session.user)
    return <SessionContext.Provider value={session}>{children}</SessionContext.Provider>

  return (
    <main className="min-h-dvh place-items-center">
      <form
        className="panel stack w-full max-w-sm"
        onSubmit={async (event) => {
          event.preventDefault()
          if (busy) return
          const fields = new FormData(event.currentTarget)
          event.currentTarget.reset()
          setBusy(true)
          setError('')
          try {
            const next = await post<Session>('/login', {
              username: fields.get('username'),
              password: fields.get('password'),
            }, 'login')
            client.clear()
            setSession(next)
            localStorage.setItem(changeKey, String(Date.now()))
          } catch (e) {
            const status = e instanceof Error ? e.message : ''
            setError(status === '429' ? 'Too many attempts. Wait before signing in again.'
              : ['400', '401'].includes(status) ? 'Invalid username or password.' : 'Sign-in unavailable. Check your connection.')
          } finally {
            setBusy(false)
          }
        }}
      >
        <div className="flex items-center gap-2 teal font-semibold"><Activity /> Signal</div>
        <h1>Sign in to the dashboard</h1>
        <label className="grid gap-2">Username
          <input name="username" autoComplete="username" required maxLength={32} />
        </label>
        <label className="grid gap-2">Password
          <input name="password" type="password" autoComplete="current-password" required maxLength={128} />
        </label>
        {error && <p className="red" role="alert">{error}</p>}
        <Button disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</Button>
      </form>
    </main>
  )
}

export function Account() {
  if (import.meta.env.MODE === 'demo') return <div className="rail-foot"><Eye size={17} /> Synthetic test data</div>
  return <PrivateAccount />
}

function ReadOnlyAccount() {
  return <div className="rail-foot"><Eye size={17} /> Read-only access</div>
}

function PrivateAccount() {
  const { user, csrfToken, mutationsEnabled } = useSession()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  if (!user || !csrfToken) return <ReadOnlyAccount />
  return (
    <div className="rail-foot">
      <div className="grid gap-1 min-w-0 wrap-anywhere">
        <strong className="text-white">{user.username}</strong>
        <span className="capitalize">{user.role}</span>
        {(!mutationsEnabled || user.role === 'viewer') && <span>Read-only access</span>}
        <button
          className="flex gap-2 items-center mt-2 text-white hover:underline"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            setFailed(false)
            try {
              await post('/logout', {}, csrfToken)
              window.dispatchEvent(new Event('session-ended'))
              localStorage.setItem(changeKey, String(Date.now()))
            } catch {
              setFailed(true)
            } finally {
              setBusy(false)
            }
          }}
        >
          <LogOut size={15} /> Sign out
        </button>
        {failed && <p role="alert">Sign-out failed. Try again.</p>}
      </div>
    </div>
  )
}
