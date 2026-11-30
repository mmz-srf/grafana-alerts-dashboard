import { Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { CookieOptions, Request, Response } from 'express';
import { AuthConfigService } from './auth-config.service';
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
}

/**
 * Stateless sessions: the session is a signed JWT in an httpOnly cookie.
 * Nothing is stored server-side, so sessions survive restarts and work with
 * multiple replicas as long as AUTH_SESSION_SECRET stays the same.
 * Rotating the secret logs everybody out.
 */
@Injectable()
export class SessionService {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: AuthConfigService,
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
    const token = readCookie(cookieHeader, SESSION_COOKIE);
    if (!token) return null;

    let payload: SessionPayload;
    try {
      payload = this.jwt.verify<SessionPayload>(token, {
        secret: this.config.sessionSecret,
        algorithms: ['HS256'],
      });
    } catch {
      return null;
    }

    const provider = this.providers.find((p) => p.id === payload.provider);
    if (!provider || !provider.isUserActive(payload.sub)) return null;

    return { id: payload.sub, name: payload.name, provider: payload.provider };
  }

  /** Sets (or renews) the session cookie. */
  issue(req: Request, res: Response, user: SessionUser): void {
    const payload: SessionPayload = {
      sub: user.id,
      name: user.name,
      provider: user.provider,
    };
    const token = this.jwt.sign(payload, {
      secret: this.config.sessionSecret,
      algorithm: 'HS256',
      expiresIn: this.config.sessionTtlSeconds,
    });
    res.cookie(SESSION_COOKIE, token, {
      ...this.cookieOptions(req),
      maxAge: this.config.sessionTtlSeconds * 1000,
    });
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
