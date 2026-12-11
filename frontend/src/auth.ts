import { reactive } from 'vue'

export interface SessionUser {
  id: string
  name: string
  provider: string
}

export interface AuthProviderInfo {
  id: string
  /** 'password' = username/password form, 'redirect' = button to loginUrl (e.g. Entra ID) */
  type: 'password' | 'redirect'
  label: string
  loginUrl?: string
}

interface SessionResponse {
  enabled: boolean
  authenticated: boolean
  user: SessionUser | null
  providers: AuthProviderInfo[]
}

/**
 * App-wide auth state. The session itself lives in an httpOnly cookie that
 * JavaScript cannot read; this only mirrors what /api/auth/session reports.
 *
 * 'unreachable' means the backend couldn't be asked yet (e.g. a wall display
 * that booted before the server); AuthGate keeps retrying in that case.
 */
export const auth = reactive({
  status: 'loading' as 'loading' | 'authenticated' | 'unauthenticated' | 'unreachable',
  enabled: false,
  user: null as SessionUser | null,
  providers: [] as AuthProviderInfo[],
})

/**
 * Bumped by every login/logout. A session check that started before such a
 * change may carry a result computed before the server revoked or created the
 * session; it must not be allowed to flip the UI back.
 */
let epoch = 0

/**
 * Asks the backend for the current session. A valid session is renewed on
 * every call, so calling this periodically keeps unattended displays logged in.
 */
export async function refreshSession(): Promise<void> {
  const startedAt = epoch
  try {
    const res = await fetch('/api/auth/session', { cache: 'no-store' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data: SessionResponse = await res.json()
    if (startedAt !== epoch) return // stale: a login/logout happened meanwhile
    auth.enabled = data.enabled
    auth.user = data.user
    auth.providers = data.providers
    auth.status = data.authenticated ? 'authenticated' : 'unauthenticated'
  } catch (e) {
    if (startedAt !== epoch) return
    console.warn('Could not check session:', e)
    // Once the dashboard is up, a temporary outage is shown by its own
    // connection indicator; don't throw the user out for it.
    if (auth.status === 'loading') auth.status = 'unreachable'
  }
}

/**
 * fetch() for /api calls. A 401 means the session is gone (expired, revoked in
 * another tab, ...): re-check it so the UI flips to the login page, and let
 * callers use sessionLost() to skip their generic error message.
 */
export async function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const res = await fetch(input, init)
  if (res.status === 401) await refreshSession()
  return res
}

/** True when a response was a 401 and the session check confirmed the login is gone. */
export function sessionLost(res: Response): boolean {
  return res.status === 401 && auth.status !== 'authenticated'
}

/** "Retry-After" (seconds or HTTP date) as a human-readable wait, or null. */
function describeRetryAfter(header: string | null): string | null {
  if (!header) return null
  let seconds = Number(header)
  if (!Number.isFinite(seconds)) {
    const at = Date.parse(header)
    if (Number.isNaN(at)) return null
    seconds = (at - Date.now()) / 1000
  }
  seconds = Math.max(1, Math.ceil(seconds))
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  return `${Math.ceil(minutes / 60)} h`
}

/** Returns an error message, or null on success. */
export async function login(username: string, password: string): Promise<string | null> {
  epoch++
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })
    if (res.status === 401) return 'Invalid username or password.'
    if (res.status === 429) {
      const wait = describeRetryAfter(res.headers.get('Retry-After'))
      return wait
        ? `Too many attempts. Try again in ${wait}.`
        : 'Too many failed attempts. Please wait a few minutes and try again.'
    }
    if (!res.ok) return `Login failed (HTTP ${res.status}).`
  } catch {
    return 'Server not reachable. Please try again.'
  }
  epoch++
  await refreshSession()
  return null
}

/**
 * Ends the session. The backend revokes it server-side (the cookie value stops
 * working even if it was copied) and closes the open websocket. That call is
 * best effort: if the backend can't be reached, the local state is cleared
 * anyway so the user is taken to the login page.
 */
export async function logout(): Promise<void> {
  epoch++
  try {
    await fetch('/api/auth/logout', { method: 'POST' })
  } catch (e) {
    console.warn('Logout request failed, session may stay valid on the server until it expires:', e)
  } finally {
    // Any session check started before this point is now stale.
    epoch++
    auth.user = null
    auth.status = 'unauthenticated'
  }
}
