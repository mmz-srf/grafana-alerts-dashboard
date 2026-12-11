# Authentication

Login is optional and **off by default**. When enabled, the dashboard, the REST
API and the WebSocket all require a session. Users are configured in a secret,
not in a database. Sessions survive restarts and redeployments, and logging
out revokes the session on the server (the list of logged-out sessions only
survives restarts if you configure `AUTH_REVOCATION_FILE`, see "Logout").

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
too predictable (fewer than 10 distinct characters, only one kind of character,
or a short pattern repeated) or no valid user is configured, the backend
refuses to start (fail closed).

## Settings

| Variable | Default | Description |
|---|---|---|
| `AUTH_ENABLED` | `false` | Turns login on. |
| `AUTH_SESSION_SECRET` | – | HMAC key for session tokens, at least 32 characters. There is no built-in fallback: without it the backend does not start. |
| `AUTH_USERS` | – | JSON array of `{username, passwordHash, name?}`. Usernames are case-insensitive. |
| `AUTH_SESSION_TTL_DAYS` | `7` | Session lifetime, sliding: every renewal (the dashboard checks in hourly) starts a new full lifetime, so a display that stays open never expires. There is **no absolute maximum session age**: as long as a client keeps refreshing, it stays logged in. That is deliberate (wall displays); the ways to end a session anyway are logout, removing the user from `AUTH_USERS`, and rotating `AUTH_SESSION_SECRET` (all sessions at once). Lowering the value is safe: logout entries are kept until the revoked token's own expiry. |
| `AUTH_REVOCATION_FILE` | – | Path of a small JSON file that keeps the logout denylist across restarts (see "Logout"). The directory must be writable by the container user; on Kubernetes use the chart's `persistence`. **Single instance only**: never share the file between replicas. |
| `AUTH_TRUST_PROXY` | – | Number of reverse proxies in front of the app (e.g. `1` behind one ingress), or an Express `trust proxy` address list. The Helm chart sets `1` by default when `ingress.enabled` is true. See "Behind a reverse proxy" below. |
| `AUTH_WS_ORIGIN_CHECK` | `true` | Rejects websocket handshakes whose `Origin` is not the app's own host, a `CORS_ORIGIN` entry or localhost. `false` (also `0`, `no`, `off`) disables the check, only needed if it wrongly rejects your proxy setup (rejections are logged with Origin and Host, once per origin). |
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
To keep logouts across restarts, add a volume (the chart runs a single pod):

```yaml
persistence:
  enabled: true
  existingClaim: my-pvc   # empty = emptyDir: survives container restarts, not pod re-creation
```

This mounts it at `/data` and sets `AUTH_REVOCATION_FILE=/data/revoked-sessions.json`.
The pod's `fsGroup: 1000` makes the volume writable for the container user
(uid 1000); if your storage class ignores `fsGroup`, fix the permissions there.
`extraVolumes` / `extraVolumeMounts` add arbitrary volumes.
Adding, removing or changing a user means updating the secret and restarting
the pod. A removed user loses access immediately after the restart, even with
an existing session.

## Behind a reverse proxy

`AUTH_TRUST_PROXY` sets Express's `trust proxy` setting **for the whole app**,
not only for login: it changes `req.ip`, `req.protocol`/`req.secure` (and so
the cookie `Secure` flag when `AUTH_COOKIE_SECURE=auto`) and `req.hostname`.

- Without it, behind an ingress every client appears with the ingress
  controller's address, so the per-IP login limit is shared by all users (ten
  mistyped passwords from anybody would block everybody). The backend logs a
  one-time warning when it sees `X-Forwarded-For` while the variable is unset.
- A number is the count of trusted proxies in front (`1` = one ingress). Use
  the exact number: the app then takes the client address that many hops from
  the right of `X-Forwarded-For`, which a client cannot forge.
- `true` trusts every hop, i.e. the *leftmost* `X-Forwarded-For` entry, which
  any client can set to anything. That defeats the login rate limit; don't use
  it on an internet-facing service.
- Leave it unset when the app is reachable directly.

## Wall displays

Log in once on the display's browser. The browser keeps the session cookie,
and the dashboard renews it every hour, so a running display stays logged in
indefinitely (sessions slide, there is no absolute cap; see
`AUTH_SESSION_TTL_DAYS`). If the session does end (secret rotated, user removed, or the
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
  (same checks, plus the `Origin` must be the app's own host (`Host` or
  `X-Forwarded-Host`, with or without the default port, case-insensitive), an
  entry of `CORS_ORIGIN` (comma separated list, same parsing as the HTTP CORS
  setup) or localhost). Cross-*site* handshakes are already kept away from the
  cookie by `SameSite=Lax`; the Origin check adds defence against pages on a
  *same-site* sibling (e.g. another subdomain) opening a socket with the
  user's cookie. Disable with `AUTH_WS_ORIGIN_CHECK=false`. Unauthenticated
  clients get `connect_error` with message `unauthorized`. Open sockets get a
  `sessionEnded` event (`{reason: 'revoked' | 'expired'}`) and are closed when
  their session is logged out (immediately) or expires (checked once a minute;
  the dashboard then re-checks its session and reconnects).
- **Passwords**: scrypt from Node's standard library, no native modules,
  compared with `timingSafeEqual`; unknown usernames are verified against a
  dummy hash so timing doesn't reveal which users exist.
- **Brute force**: every failed login waits one second. Attempts are counted
  when they *start* (so a concurrent burst can't slip past the limit; a slot
  is given back if the password was right):
  - hard limit, `429` with `Retry-After`: 20 attempts per client address and 8
    per (username, client address) within 15 minutes. IPv6 clients are grouped
    by /64. The per-user limit is per address on purpose: a stranger guessing
    wrong passwords for `ops` can't lock `ops` out from the user's own address.
  - per username over all addresses there is no block, only a delay that grows
    (250 ms per attempt above 40 in 15 minutes, up to 10 s), which slows a
    distributed guessing run but still accepts the right password.
  - at most 3 logins per address and 16 overall are verified at the same time
    (excess gets `429`), so password hashing can't pile up.
  - counters are in memory, per instance, and bounded (10,000 keys; when full,
    expired and then the oldest not-yet-blocked keys are dropped, a blocked key
    is never evicted to make room). Failed attempts are logged without the typed
    username unless it is a real user, so a password typed into the username
    field does not end up in the logs.
- **Logout** (`POST /api/auth/logout`) deletes the cookie **and revokes the
  session on the server**: its `sid` goes on an in-memory denylist, so a copy
  of the cookie is rejected afterwards (HTTP `401`, websocket handshake
  `unauthorized`) and the session's open websockets are disconnected. Renewals
  keep the same `sid`, so earlier and later copies of the token are all
  covered. Other sessions of the same user (e.g. the wall display logged in
  with the same account) are not affected. Every login creates a new `sid`.
  The dashboard calls the endpoint on "Log out" and clears its local state
  even if the call fails.
  - An entry is kept until the revoked token's own expiry, or one full
    session lifetime under the current `AUTH_SESSION_TTL_DAYS`, whichever is
    later, then pruned automatically. Lowering the TTL therefore does not
    bring old long-lived tokens back. (Best effort: if the presented token is
    an older renewal and the backend restarted in between, the later of the
    two is not known; rotate the secret if you need certainty.) Soft limit of
    10,000 entries: live entries are never evicted, above the limit an error is
    logged.
  - The denylist lives in memory of the backend process. With the signing
    secret unchanged, a **restart forgets it** and a logged-out but not yet
    expired token works again. Set `AUTH_REVOCATION_FILE` to a path on a
    writable (on Kubernetes: persistent) volume to keep it across restarts;
    otherwise keep `AUTH_SESSION_TTL_DAYS` short. Rotating `AUTH_SESSION_SECRET`
    invalidates all sessions at once and is the emergency switch.
  - The file is written shortly (about half a second) after a logout, fsynced
    and renamed into place, and once more on a clean shutdown (SIGTERM). A crash
    or kill -9 within that moment can lose the last logouts.
  - Startup behaviour: if the directory isn't writable the backend refuses to
    start with a clear message. An empty, garbled or non-object file is moved to
    `<file>.corrupt-<timestamp>`, a loud error is logged and the backend starts
    with an empty list (it would otherwise crash-loop on something only a
    human can fix; logouts recorded in that file are no longer enforced). A file
    that exists but can't be read (permissions, I/O error) stops the startup.
  - It is **single instance only**: the list is per process, and replicas that
    share the file overwrite each other's entries, so a shared volume makes
    things worse, not better. With more than one replica a logout only takes
    effect on the replica that handled it. Keep one replica (the chart runs a
    single pod) if immediate logout matters.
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
