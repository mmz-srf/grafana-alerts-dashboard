import { Inject, Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomBytes } from 'crypto';
import type { CookieOptions, Request, Response } from 'express';
import { AuthConfigService } from './auth-config.service';
import { RevocationService } from './revocation.service';
import {
  AUTH_PROVIDERS,
  AuthProvider,
  AuthProviderInfo,
  SessionUser,
} from './auth.types';

export const SESSION_COOKIE = 'gad_session';

interface SessionPayload {
  sub: string;
  name: string;
  provider: string;
  /**
   * Session id: random, created at login and carried over when the token is
   * renewed. Logout revokes it, which kills every token of that session
   * (including copies and earlier renewals).
   */
  sid: string;
  /** Standard JWT expiry, seconds since epoch. */
  exp: number;
}

/** A verified, not revoked session. `sid` is internal and never sent to the browser. */
export interface ResolvedSession {
  user: SessionUser;
  sid: string;
  /** Expiry of the presented token, epoch ms. */
  expiresAt: number;
}

/**
 * Sessions are signed JWTs (HS256) in an httpOnly cookie. Validation is
 * stateless (signature + expiry + user still configured) except for the
 * logout denylist (RevocationService) that is consulted on every lookup.
 * Rotating AUTH_SESSION_SECRET logs everybody out.
 */
@Injectable()
export class SessionService {
  private readonly logger = new Logger(SessionService.name);
  /** sid -> latest expiry (epoch ms) issued by this instance; lets open sockets notice renewals. */
  private readonly latestExpiry = new Map<string, number>();

  constructor(
    private readonly jwt: JwtService,
    private readonly config: AuthConfigService,
    private readonly revocations: RevocationService,
    @Inject(AUTH_PROVIDERS) private readonly providers: AuthProvider[],
  ) {}

  get enabled(): boolean {
    return this.config.enabled;
  }

  listProviders(): AuthProviderInfo[] {
    return this.providers.map((p) => p.describe());
  }

  /** Returns the session user from a raw `Cookie` header, or null if absent/invalid. */
  resolve(cookieHeader: string | undefined): SessionUser | null {
    return this.resolveSession(cookieHeader)?.user ?? null;
  }

  /** Like resolve(), but also returns the session id and token expiry. */
  resolveSession(cookieHeader: string | undefined): ResolvedSession | null {
    const token = readCookie(cookieHeader, SESSION_COOKIE);
    const payload = token ? this.verify(token) : null;
    if (!payload || this.revocations.isRevoked(payload.sid)) return null;

    const provider = this.providers.find((p) => p.id === payload.provider);
    if (!provider || !provider.isUserActive(payload.sub)) return null;

    return {
      user: { id: payload.sub, name: payload.name, provider: payload.provider },
      sid: payload.sid,
      expiresAt: payload.exp * 1000,
    };
  }

  /**
   * Sets the session cookie. Pass the `sid` of the current session to renew it;
   * omit it at login so every login starts a fresh session id.
   */
  issue(req: Request, res: Response, user: SessionUser, sid?: string): void {
    const sessionId = sid ?? randomBytes(16).toString('base64url');
    const payload = {
      sub: user.id,
      name: user.name,
      provider: user.provider,
      sid: sessionId,
    };
    const token = this.jwt.sign(payload, {
      secret: this.config.sessionSecret,
      algorithm: 'HS256',
      expiresIn: this.config.sessionTtlSeconds,
    });
    this.trackExpiry(sessionId, Date.now() + this.config.sessionTtlSeconds * 1000);
    res.cookie(SESSION_COOKIE, token, {
      ...this.cookieOptions(req),
      maxAge: this.config.sessionTtlSeconds * 1000,
    });
  }

  /**
   * Logout: puts the session of the presented cookie on the denylist (so the
   * token stops working even if someone copied it) and closes its websockets.
   * Works for any validly signed token, even if the user is no longer configured.
   */
  revoke(cookieHeader: string | undefined): void {
    const token = readCookie(cookieHeader, SESSION_COOKIE);
    const payload = token ? this.verify(token) : null;
    if (!payload) return;
    // Keep the entry until no token of this session can still be valid: the
    // presented token's own expiry, the newest renewal this instance issued,
    // or one full lifetime under the *current* TTL (renewals only happen
    // while the session is valid), whichever is latest. Using the token's own
    // `exp` keeps tokens issued under a longer, since lowered, AUTH_SESSION_TTL_DAYS
    // revoked for their whole life.
    const until = Math.max(
      payload.exp * 1000,
      this.latestExpiry.get(payload.sid) ?? 0,
      Date.now() + this.config.sessionTtlSeconds * 1000,
    );
    this.revocations.revoke(payload.sid, until);
    this.latestExpiry.delete(payload.sid);
    this.logger.log(`User "${payload.sub}" logged out`);
  }

  /** Latest expiry (epoch ms) known for a session, if this instance issued a renewal. */
  expiryOf(sid: string): number | undefined {
    return this.latestExpiry.get(sid);
  }

  /** True once the session was logged out. */
  isRevoked(sid: string): boolean {
    return this.revocations.isRevoked(sid);
  }

  /** Subscribes to logouts, e.g. to close that session's websockets. */
  onRevoked(listener: (sid: string) => void): () => void {
    return this.revocations.onRevoked(listener);
  }

  private verify(token: string): SessionPayload | null {
    try {
      const payload = this.jwt.verify<SessionPayload>(token, {
        secret: this.config.sessionSecret,
        algorithms: ['HS256'],
      });
      // Tokens without a session id (issued before revocation existed) can't be revoked: refuse them.
      if (typeof payload.sid !== 'string' || !payload.sid) return null;
      return payload;
    } catch {
      return null;
    }
  }

  private trackExpiry(sid: string, expiresAt: number): void {
    const now = Date.now();
    for (const [key, exp] of this.latestExpiry) {
      if (exp <= now) this.latestExpiry.delete(key);
    }
    this.latestExpiry.set(sid, expiresAt);
  }

  clear(req: Request, res: Response): void {
    res.clearCookie(SESSION_COOKIE, this.cookieOptions(req));
  }

  private cookieOptions(req: Request): CookieOptions {
    const secure =
      this.config.cookieSecure === 'auto'
        ? isHttps(req)
        : this.config.cookieSecure;
    return { httpOnly: true, sameSite: 'lax', secure, path: '/' };
  }
}

function isHttps(req: Request): boolean {
  if (req.secure) return true;
  const forwarded = req.headers['x-forwarded-proto'];
  const proto = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return proto?.split(',')[0].trim().toLowerCase() === 'https';
}

/** Minimal Cookie header parser, shared by HTTP requests and socket handshakes. */
export function readCookie(
  header: string | undefined,
  name: string,
): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1 || part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}
