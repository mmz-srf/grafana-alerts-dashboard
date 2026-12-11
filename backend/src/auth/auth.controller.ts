import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from './auth.guard';
import { LocalAuthProvider } from './local-auth.provider';
import { readCookie, SESSION_COOKIE, SessionService } from './session.service';
import { SessionResponse, SessionUser } from './auth.types';
import { AuthConfigService } from './auth-config.service';
import { LoginLimiter } from './login-throttle';

@Public()
@Controller('api/auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);
  /** See login-throttle.ts for the limits and why they are shaped this way. */
  private readonly limiter = new LoginLimiter();
  private warnedAboutForwardedFor = false;

  constructor(
    private readonly sessions: SessionService,
    private readonly local: LocalAuthProvider,
    private readonly config: AuthConfigService,
  ) {}

  /**
   * Tells the frontend whether auth is on, who is logged in and which login
   * options to show. A valid session is renewed on every call (sliding
   * expiry); the frontend calls this periodically so unattended wall
   * displays stay logged in.
   */
  @Get('session')
  @Header('Cache-Control', 'no-store')
  session(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): SessionResponse {
    if (!this.sessions.enabled) {
      return { enabled: false, authenticated: true, user: null, providers: [] };
    }

    this.warnIfProxyNotTrusted(req);
    const session = this.sessions.resolveSession(req.headers.cookie);
    const user = session?.user ?? null;
    if (session) {
      // Same session id: renewing must not make a logged-out session reappear.
      this.sessions.issue(req, res, session.user, session.sid);
    } else if (readCookie(req.headers.cookie, SESSION_COOKIE)) {
      // Expired, tampered or revoked: drop the stale cookie.
      this.sessions.clear(req, res);
    }

    return {
      enabled: true,
      authenticated: !!user,
      user,
      providers: this.sessions.listProviders(),
    };
  }

  @Post('login')
  @HttpCode(200)
  async login(
    @Body() body: { username?: unknown; password?: unknown },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ user: SessionUser }> {
    if (!this.sessions.enabled || !this.local.isConfigured()) {
      throw new NotFoundException();
    }

    this.warnIfProxyNotTrusted(req);
    const username =
      typeof body?.username === 'string'
        ? body.username.trim().toLowerCase().slice(0, 64)
        : '';
    const decision = this.limiter.begin(req.ip ?? '', username);
    if (!decision.allowed) {
      res.setHeader('Retry-After', String(Math.max(1, decision.retryAfterSeconds)));
      throw new HttpException(
        'Too many failed login attempts. Try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    let user: SessionUser | null = null;
    try {
      // Progressive delay once a username is being guessed from many places.
      if (decision.delayMs > 0) await sleep(decision.delayMs);
      user = await this.local.authenticate(body?.username, body?.password);
    } finally {
      // An attempt that ended in an error counts as failed.
      this.limiter.finish(decision.ticket, !!user);
    }
    if (!user) throw new UnauthorizedException('Invalid username or password');

    this.sessions.issue(req, res, user);
    return { user };
  }

  /**
   * Revokes the session server-side (the token is useless afterwards, even if
   * copied) and drops the cookie. Idempotent and always 204.
   */
  @Post('logout')
  @HttpCode(204)
  logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    if (this.sessions.enabled) this.sessions.revoke(req.headers.cookie);
    this.sessions.clear(req, res);
  }

  /**
   * Behind a reverse proxy without AUTH_TRUST_PROXY every client shares the
   * proxy's address, so the per-IP login limit would hit all users together.
   * Say so once, as soon as a forwarding header shows up.
   */
  private warnIfProxyNotTrusted(req: Request): void {
    if (
      this.warnedAboutForwardedFor ||
      this.config.trustProxy !== undefined ||
      !req.headers['x-forwarded-for']
    ) {
      return;
    }
    this.warnedAboutForwardedFor = true;
    this.logger.warn(
      'Received an X-Forwarded-For header but AUTH_TRUST_PROXY is not set: all clients ' +
        'are seen with the proxy\'s address, so the login rate limit is shared by every user ' +
        'and one client can lock the others out. Set AUTH_TRUST_PROXY to the number of ' +
        'proxies in front of the app (e.g. 1). See docs/AUTHENTICATION.md.',
    );
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
