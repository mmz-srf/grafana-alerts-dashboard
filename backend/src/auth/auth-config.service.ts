import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const MIN_SECRET_LENGTH = 32;
/** Rejects obviously weak secrets such as 'aaaa…' or '1234512345…'. */
const MIN_SECRET_DISTINCT_CHARS = 10;
const DEFAULT_TTL_DAYS = 7;

/** Express `trust proxy` setting: hop count, boolean, or a subnet/address list. */
export type TrustProxySetting = number | boolean | string;

/**
 * Global auth settings, read once at startup.
 *
 * Auth is opt-in (AUTH_ENABLED=true). When it is enabled the app refuses to
 * start without a usable session secret, so a misconfiguration fails closed
 * instead of silently exposing the dashboard.
 */
@Injectable()
export class AuthConfigService {
  private readonly logger = new Logger(AuthConfigService.name);

  readonly enabled: boolean;
  /** HMAC secret for session tokens. Keep it stable so sessions survive restarts. */
  readonly sessionSecret: string;
  readonly sessionTtlSeconds: number;
  /** 'auto' = Secure flag when the request arrived via HTTPS (incl. X-Forwarded-Proto). */
  readonly cookieSecure: boolean | 'auto';
  /**
   * Optional file the logout denylist is persisted to, so revoked sessions stay
   * revoked across restarts. Empty = in-memory only. See docs/AUTHENTICATION.md.
   */
  readonly revocationFile: string;
  /**
   * AUTH_TRUST_PROXY, applied globally as Express `trust proxy` (affects
   * req.ip, req.protocol and req.secure, not just the login rate limit).
   * undefined = not set, X-Forwarded-* headers are ignored.
   */
  readonly trustProxy: TrustProxySetting | undefined;
  /** Reject websocket handshakes whose Origin is not the app's own host (AUTH_WS_ORIGIN_CHECK, default on). */
  readonly wsOriginCheck: boolean;

  constructor(config: ConfigService) {
    this.enabled = parseBool(config.get<string>('AUTH_ENABLED'), false);
    this.sessionSecret = config.get<string>('AUTH_SESSION_SECRET', '');

    const ttlDays = Number(
      config.get<string>('AUTH_SESSION_TTL_DAYS', String(DEFAULT_TTL_DAYS)),
    );
    if (!Number.isFinite(ttlDays) || ttlDays <= 0) {
      throw new Error('AUTH_SESSION_TTL_DAYS must be a positive number');
    }
    this.sessionTtlSeconds = Math.round(ttlDays * 24 * 60 * 60);

    const secure = config.get<string>('AUTH_COOKIE_SECURE', 'auto');
    this.cookieSecure = secure === 'auto' ? 'auto' : parseBool(secure, true);

    this.revocationFile = config.get<string>('AUTH_REVOCATION_FILE', '').trim();
    this.trustProxy = parseTrustProxy(config.get<string>('AUTH_TRUST_PROXY', ''));
    this.wsOriginCheck = !['false', '0', 'no', 'off'].includes(
      config.get<string>('AUTH_WS_ORIGIN_CHECK', '').trim().toLowerCase(),
    );

    if (!this.enabled) {
      this.logger.warn(
        'Authentication is disabled (AUTH_ENABLED is not "true"). The dashboard is publicly accessible.',
      );
      return;
    }

    if (this.sessionSecret.length < MIN_SECRET_LENGTH) {
      throw new Error(
        `AUTH_ENABLED=true requires AUTH_SESSION_SECRET with at least ${MIN_SECRET_LENGTH} characters ` +
          '(generate one with: openssl rand -base64 48)',
      );
    }
    const weakness = secretWeakness(this.sessionSecret);
    if (weakness) {
      throw new Error(
        `AUTH_SESSION_SECRET is too predictable (${weakness}); ` +
          'generate one with: openssl rand -base64 48',
      );
    }
    this.logger.log(
      `Authentication enabled, sessions valid for ${ttlDays} day(s) (renewed while in use)`,
    );
  }
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return ['true', '1', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** Returns why a secret looks guessable, or null. Deliberately simple, not an entropy estimator. */
export function secretWeakness(secret: string): string | null {
  if (new Set(secret).size < MIN_SECRET_DISTINCT_CHARS) {
    return 'too few distinct characters';
  }
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter((re) =>
    re.test(secret),
  ).length;
  if (classes < 2) return 'only one kind of character (letters or digits)';
  // A short unit repeated over and over, e.g. "abcdefghijklmnop" x 3.
  for (let unit = 1; unit <= 16; unit++) {
    let repeats = true;
    for (let i = unit; i < secret.length && repeats; i++) {
      repeats = secret[i] === secret[i - unit];
    }
    if (repeats) return 'a short pattern repeated';
  }
  return null;
}

function parseTrustProxy(raw: string | undefined): TrustProxySetting | undefined {
  const value = (raw ?? '').trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value);
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value; // e.g. "loopback, 10.0.0.0/8" (Express subnet list)
}
