import type { DashboardReader } from './dataAccess'

export const configurationCode = 'DASHBOARD_NOT_CONFIGURED'
const base = '/api/v1/dashboard'

export const connectedReader: DashboardReader = {
  async read(path, signal) {
    const response = await fetch(base + path, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      redirect: 'error',
    })
    // Only accept the proxy's known configuration code. Never display server error text.
    if (response.status === 503) {
      const body = await response.json().catch(() => null)
      if (body?.code === configurationCode) throw new Error(configurationCode)
    }
    if (response.status === 401) window.dispatchEvent(new Event('session-ended'))
    if (!response.ok) throw new Error(String(response.status))
    return response.json()
  },
}

export async function connectedPost<T>(path: string, body: object, csrf: string): Promise<T> {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Dashboard-CSRF': csrf },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25_000),
    redirect: 'error',
  })
  if (!response.ok) {
    if (response.status === 401 && path !== '/login') window.dispatchEvent(new Event('session-ended'))
    if (response.status === 409) {
      const body = await response.json().catch(() => null)
      if (typeof body?.code === 'string' && /^[A-Z_]{1,64}$/.test(body.code)) {
        throw new Error('409', { cause: body.code })
      }
    }
    throw new Error(String(response.status))
  }
  return response.json()
}
