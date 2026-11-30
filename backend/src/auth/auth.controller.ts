import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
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

@Public()
@Controller('api/auth')
export class AuthController {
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

    const user = this.sessions.resolve(req.headers.cookie);
    if (user) {
      this.sessions.issue(req, res, user);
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

    const user = await this.local.authenticate(body?.username, body?.password);
    if (!user) throw new UnauthorizedException('Invalid username or password');

    this.sessions.issue(req, res, user);
    return { user };
  }

  @Post('logout')
  @HttpCode(204)
  logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    this.sessions.clear(req, res);
  }
}
