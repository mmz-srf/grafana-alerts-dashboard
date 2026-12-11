# Authentication

Login is optional and **off by default**. When enabled, the dashboard, the REST
API and the WebSocket all require a session. Users are configured in a secret,
not in a database. Sessions survive restarts and redeployments, and logging
out revokes the session on the server.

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

If `AUTH_ENABLED=true` but the secret is missing, too short (< 32 characters),
too predictable (fewer than 10 distinct characters) or no valid user is
configured, the backend refuses to start (fail closed).

## Settings

| Variable | Default | Description |
|---|---|---|
| `AUTH_ENABLED` | `false` | Turns login on. |
| `AUTH_SESSION_SECRET` | – | HMAC key for session tokens, at least 32 characters. There is no built-in fallback: without it the backend does not start. |
| `AUTH_USERS` | – | JSON array of `{username, passwordHash, name?}`. Usernames are case-insensitive. |
| `AUTH_SESSION_TTL_DAYS` | `7` | Session lifetime. Sliding: renewed whenever the dashboard is open (it checks in hourly), so a running display never expires. Shorter means less exposure for a stolen cookie and a smaller denylist. |
| `AUTH_REVOCATION_FILE` | – | Optional path of a small JSON file that keeps the logout denylist across restarts (see "Logout" below). The directory must be writable and, on Kubernetes, backed by a volume. |
| `AUTH_TRUST_PROXY` | – | Number of reverse proxies in front of the app (e.g. `1` behind one ingress). Makes the login rate limit see the real client IP instead of the proxy's. Leave unset when the app is reachable directly, otherwise clients could spoof `X-Forwarded-For`. |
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

- **Session**: a signed JWT (HS256, pinned on verification, so `alg: none` and
  other algorithms are refused) in an `httpOnly`, `SameSite=Lax` cookie named
  `gad_session`. The token carries `sub`, `name`, `provider`, a random session
  id `sid` and `exp`. It is never readable by JavaScript and never put in a URL,
  a header or `localStorage`.
- **HTTP**: a global guard (`backend/src/auth/auth.guard.ts`) protects every
  route except those marked `@Public()` — `/health`, the SPA shell (so the
  login page can load) and `/api/auth/*`. Each request checks signature,
  expiry, the logout denylist and that the user is still configured.
- **WebSocket**: the socket.io handshake is checked in `AlertsGateway.afterInit`
  (same checks, plus the `Origin` must be the app's own host, a `CORS_ORIGIN`
  entry or localhost, which stops cross-site websocket hijacking). Unauthenticated
  clients get `connect_error` with message `unauthorized`. Open sockets are
  closed when their session is logged out (immediately) or expires (checked
  once a minute).
- **Passwords**: scrypt from Node's standard library, no native modules,
  compared with `timingSafeEqual`; unknown usernames are verified against a
  dummy hash so timing doesn't reveal which users exist.
- **Brute force**: every failed login waits one second, and after 10 failures
  per client IP or 20 per username within 15 minutes further attempts get
  `429` with `Retry-After` (in memory, per instance). Failed attempts are
  logged without the typed username unless it is a real user, so a password
  typed into the username field does not end up in the logs.
- **Logout** (`POST /api/auth/logout`) deletes the cookie **and revokes the
  session on the server**: its `sid` goes on an in-memory denylist, so a copy
  of the cookie is rejected afterwards (HTTP `401`, websocket handshake
  `unauthorized`) and the session's open websockets are disconnected. Renewals
  keep the same `sid`, so earlier and later copies of the token are all
  covered. Other sessions of the same user (e.g. the wall display logged in
  with the same account) are not affected. Every login creates a new `sid`.
  The dashboard calls the endpoint on "Log out" and clears its local state
  even if the call fails.
  - Entries are kept for one full session lifetime (`AUTH_SESSION_TTL_DAYS`)
    and then pruned automatically.
  - The denylist lives in memory of the backend process. With the signing
    secret unchanged, a **restart forgets it** and a logged-out but not yet
    expired token works again. Set `AUTH_REVOCATION_FILE` to a path on a
    writable (on Kubernetes: persistent) volume to keep it across restarts;
    otherwise keep `AUTH_SESSION_TTL_DAYS` short. Rotating `AUTH_SESSION_SECRET`
    invalidates all sessions at once and is the emergency switch.
  - It is also **per instance**. With more than one replica a logout only
    takes effect on the replica that handled it (unless the file is on a shared
    volume and the replicas are restarted). Run a single replica (the chart's
    default) if immediate logout matters.
  - Tokens issued by versions before this change have no `sid` and are
    refused, so everyone has to log in once after the upgrade.

API:

| Route | Purpose |
|---|---|
| `GET /api/auth/session` | `{enabled, authenticated, user, providers}`; renews a valid session. |
| `POST /api/auth/login` | `{username, password}` → sets the cookie (`401` wrong credentials, `429` too many failures). |
| `POST /api/auth/logout` | Revokes the session, clears the cookie, closes its websockets. Always `204`. |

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
     and redirect to `/`. A new session id is created for every `issue` without
   `sid`, so logout and the denylist work for Entra sessions unchanged.
3. Register the provider in the `AUTH_PROVIDERS` factory in `auth.module.ts`.

The login page renders a button for every provider of type `redirect`
automatically, and hides the password form when no local users are configured.
