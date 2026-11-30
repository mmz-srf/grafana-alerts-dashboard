# Authentication

Login is optional and **off by default**. When enabled, the dashboard, the REST
API and the WebSocket all require a session. Users are configured in a secret,
not in a database. Sessions survive restarts and redeployments.

## Quick start

1. Generate a session secret (keep it stable — changing it logs everybody out):

   ```bash
   openssl rand -base64 48
   ```

2. Generate a password hash per user:

   ```bash
   # Local checkout (asks for the password twice, prints only the hash)
   npm run -s hash-password --workspace=backend

   # Or with the Docker image
   docker run --rm -it ghcr.io/mms-gianni/grafana-alerts-dashboard dist/cli/hash-password.js
   ```

3. Configure the backend:

   ```env
   AUTH_ENABLED=true
   AUTH_SESSION_SECRET=<output of step 1>
   AUTH_USERS='[{"username":"ops","passwordHash":"scrypt:32768:8:1:...","name":"Ops Team"},{"username":"wall","passwordHash":"scrypt:32768:8:1:..."}]'
   ```

If `AUTH_ENABLED=true` but the secret is missing/too short or no valid user is
configured, the backend refuses to start (fail closed).

## Settings

| Variable | Default | Description |
|---|---|---|
| `AUTH_ENABLED` | `false` | Turns login on. |
| `AUTH_SESSION_SECRET` | – | HMAC key for session tokens, at least 32 characters. |
| `AUTH_USERS` | – | JSON array of `{username, passwordHash, name?}`. Usernames are case-insensitive. |
| `AUTH_SESSION_TTL_DAYS` | `30` | Session lifetime. Sliding: renewed whenever the dashboard is open (it checks in hourly). |
| `AUTH_COOKIE_SECURE` | `auto` | `auto` sets the cookie's `Secure` flag when the request came in over HTTPS (incl. `X-Forwarded-Proto` from an ingress). `true`/`false` to force. |

## Kubernetes (Helm)

`AUTH_SESSION_SECRET` and `AUTH_USERS` belong in the same secret as
`GRAFANA_INSTANCES`; `AUTH_ENABLED` is a plain env value:

```yaml
env:
  AUTH_ENABLED: "true"

secrets:
  create: true
  GRAFANA_INSTANCES: '[...]'
  AUTH_SESSION_SECRET: "<openssl rand -base64 48>"
  AUTH_USERS: '[{"username":"ops","passwordHash":"scrypt:...","name":"Ops Team"}]'
```

With `secrets.create: false`, add the two keys to your externally managed secret.
Adding, removing or changing a user means updating the secret and restarting
the pod. A removed user loses access immediately after the restart, even with
an existing session.

## Wall displays

Log in once on the display's browser. The browser keeps the session cookie,
and the dashboard renews it every hour, so a running display stays logged in
indefinitely. If the session does end (secret rotated, user removed, or the
display was off for longer than `AUTH_SESSION_TTL_DAYS`), the display shows
the login page.

Kiosk browsers that wipe cookies on restart (incognito/guest profiles) need a
persistent profile, otherwise someone has to log in after every reboot.

## How it works

- **Session**: a signed JWT (HS256) in an `httpOnly`, `SameSite=Lax` cookie
  named `gad_session`. Nothing is stored server-side, which is why sessions
  survive restarts and work across replicas.
- **HTTP**: a global guard (`backend/src/auth/auth.guard.ts`) protects every
  route except those marked `@Public()` — `/health`, the SPA shell (so the
  login page can load) and `/api/auth/*`.
- **WebSocket**: the socket.io handshake is checked in `AlertsGateway.afterInit`.
  Unauthenticated clients get `connect_error` with message `unauthorized`.
- **Passwords**: scrypt from Node's standard library, no native modules.
  Failed logins are delayed by one second.
- **Logout** deletes the cookie in the browser. Since sessions are stateless, a
  copied token stays valid until it expires; to cut off all sessions at once,
  rotate `AUTH_SESSION_SECRET`.

API:

| Route | Purpose |
|---|---|
| `GET /api/auth/session` | `{enabled, authenticated, user, providers}`; renews a valid session. |
| `POST /api/auth/login` | `{username, password}` → sets the cookie. |
| `POST /api/auth/logout` | Clears the cookie. |

## Adding Entra ID (OIDC) later

The session layer doesn't care how a user logged in, so Entra ID can be added
next to (or instead of) local users without touching the guard, the gateway or
the dashboard:

1. Create `backend/src/auth/entra-auth.provider.ts` implementing `AuthProvider`
   (`auth.types.ts`): `id = 'entra'`, `isConfigured()` when e.g.
   `AUTH_ENTRA_TENANT_ID`/`CLIENT_ID`/`CLIENT_SECRET` are set, and
   `describe()` returning
   `{ id: 'entra', type: 'redirect', label: 'Sign in with Microsoft', loginUrl: '/api/auth/entra/login' }`.
   `isUserActive()` can check an allow-list of groups or simply return `true`.
2. Add a controller (marked `@Public()`) with
   - `GET /api/auth/entra/login` → redirect to Entra's authorize endpoint
     (authorization code flow with PKCE, e.g. via `openid-client`),
   - `GET /api/auth/entra/callback` → validate the code/ID token, then call
     `sessionService.issue(req, res, { id: claims.oid, name: claims.name, provider: 'entra' })`
     and redirect to `/`.
3. Register the provider in the `AUTH_PROVIDERS` factory in `auth.module.ts`.

The login page renders a button for every provider of type `redirect`
automatically, and hides the password form when no local users are configured.
