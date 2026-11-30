/**
 * The identity stored in a session. It is provider-agnostic: a local
 * username/password login and a future Entra ID (OIDC) login both end up as a
 * SessionUser, so guards and the WebSocket gateway never care where it came from.
 */
export interface SessionUser {
  /** Stable user id within the provider (local: lower-cased username, Entra: oid). */
  id: string;
  /** Display name shown in the UI. */
  name: string;
  /** Id of the AuthProvider that authenticated the user, e.g. 'local' or 'entra'. */
  provider: string;
}

/** What the login page needs to know to offer a provider. */
export interface AuthProviderInfo {
  id: string;
  /**
   * 'password': the login page shows a username/password form that posts to
   *             /api/auth/login.
   * 'redirect': the login page shows a button linking to `loginUrl`
   *             (e.g. an OIDC flow such as Entra ID).
   */
  type: 'password' | 'redirect';
  label: string;
  loginUrl?: string;
}

/**
 * A source of identities. To add Entra ID later, implement this interface,
 * add the provider to the AUTH_PROVIDERS factory in auth.module.ts and add a
 * controller for its redirect/callback routes that ends with
 * `SessionService.issue(...)`.
 */
export interface AuthProvider {
  readonly id: string;
  /** False if the provider has no configuration; it is then left out entirely. */
  isConfigured(): boolean;
  describe(): AuthProviderInfo;
  /**
   * Re-checked on every session lookup, so removing a user from the
   * configuration revokes their existing sessions as well.
   */
  isUserActive(userId: string): boolean;
}

export const AUTH_PROVIDERS = Symbol('AUTH_PROVIDERS');

export interface SessionResponse {
  enabled: boolean;
  authenticated: boolean;
  user: SessionUser | null;
  providers: AuthProviderInfo[];
}
