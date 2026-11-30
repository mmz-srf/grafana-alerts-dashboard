import {
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { SessionService } from './session.service';
import { SessionUser } from './auth.types';

const IS_PUBLIC_KEY = 'isPublic';

/** Marks a route (or controller) as reachable without a session. */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

export type AuthenticatedRequest = Request & { user?: SessionUser };

/**
 * Registered globally (APP_GUARD): every HTTP route requires a session unless
 * it is marked @Public(). WebSocket connections are authenticated once at the
 * handshake in AlertsGateway, so ws contexts pass through here.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (!this.sessions.enabled || context.getType() !== 'http') return true;

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const user = this.sessions.resolve(req.headers.cookie);
    if (!user) throw new UnauthorizedException();

    req.user = user;
    return true;
  }
}
