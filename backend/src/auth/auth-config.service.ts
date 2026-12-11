import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const MIN_SECRET_LENGTH = 32;
/** Rejects obviously weak secrets such as 'aaaa…' or '1234512345…'. */
const MIN_SECRET_DISTINCT_CHARS = 10;
const DEFAULT_TTL_DAYS = 7;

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
    if (new Set(this.sessionSecret).size < MIN_SECRET_DISTINCT_CHARS) {
      throw new Error(
        'AUTH_SESSION_SECRET is too predictable (too few distinct characters); ' +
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
