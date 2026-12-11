import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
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
import { LoginThrottle } from './login-throttle';

// Failed attempts per client IP / per username within the window. Generous
// enough for typos, small enough to make online guessing pointless.
const THROTTLE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES_PER_IP = 10;
const MAX_FAILURES_PER_USERNAME = 20;

@Public()
@Controller('api/auth')
export class AuthController {
  private readonly ipThrottle = new LoginThrottle(MAX_FAILURES_PER_IP, THROTTLE_WINDOW_MS);
  private readonly userThrottle = new LoginThrottle(
    MAX_FAILURES_PER_USERNAME,
    THROTTLE_WINDOW_MS,
  );

  constructor(
    private readonly sessions: SessionService,
    private readonly local: LocalAuthProvider,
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

    const ipKey = req.ip ?? 'unknown';
    const userKey =
      typeof body?.username === 'string'
        ? body.username.trim().toLowerCase().slice(0, 64)
        : '';
    const retryAfter = Math.max(
      this.ipThrottle.retryAfterSeconds(ipKey),
      userKey ? this.userThrottle.retryAfterSeconds(userKey) : 0,
    );
    if (retryAfter > 0) {
      res.setHeader('Retry-After', String(retryAfter));
      throw new HttpException(
        'Too many failed login attempts. Try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const user = await this.local.authenticate(body?.username, body?.password);
    if (!user) {
      this.ipThrottle.recordFailure(ipKey);
      if (userKey) this.userThrottle.recordFailure(userKey);
      throw new UnauthorizedException('Invalid username or password');
    }

    // Not resetting the IP counter: a client that owns one valid account must
    // not be able to wipe its failure count while guessing other passwords.
    this.userThrottle.reset(userKey);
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
}
