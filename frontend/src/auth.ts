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
 * Asks the backend for the current session. A valid session is renewed on
 * every call, so calling this periodically keeps unattended displays logged in.
 */
export async function refreshSession(): Promise<void> {
  try {
    const res = await fetch('/api/auth/session', { cache: 'no-store' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data: SessionResponse = await res.json()
    auth.enabled = data.enabled
    auth.user = data.user
    auth.providers = data.providers
    auth.status = data.authenticated ? 'authenticated' : 'unauthenticated'
  } catch (e) {
    console.warn('Could not check session:', e)
    // Once the dashboard is up, a temporary outage is shown by its own
    // connection indicator; don't throw the user out for it.
    if (auth.status === 'loading') auth.status = 'unreachable'
  }
}

/** Returns an error message, or null on success. */
export async function login(username: string, password: string): Promise<string | null> {
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })
    if (res.status === 401) return 'Invalid username or password.'
    if (res.status === 429) return 'Too many failed attempts. Please wait a few minutes and try again.'
    if (!res.ok) return `Login failed (HTTP ${res.status}).`
  } catch {
    return 'Server not reachable. Please try again.'
  }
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
  try {
    await fetch('/api/auth/logout', { method: 'POST' })
  } catch (e) {
    console.warn('Logout request failed, session may stay valid on the server until it expires:', e)
  } finally {
    auth.user = null
    auth.status = 'unauthenticated'
  }
}
