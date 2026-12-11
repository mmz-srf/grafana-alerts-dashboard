import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { AuthConfigService } from './auth-config.service';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { AUTH_PROVIDERS, AuthProvider } from './auth.types';
import { LocalAuthProvider } from './local-auth.provider';
import { RevocationService } from './revocation.service';
import { SessionService } from './session.service';

@Module({
  // The secret is passed per call from AuthConfigService.
  imports: [JwtModule.register({})],
  controllers: [AuthController],
  providers: [
    AuthConfigService,
    LocalAuthProvider,
    {
      // All login methods. To add Entra ID: implement AuthProvider, add it to
      // `inject` here and give it a controller for its redirect/callback.
      provide: AUTH_PROVIDERS,
      inject: [AuthConfigService, LocalAuthProvider],
      useFactory: (
        config: AuthConfigService,
        ...candidates: AuthProvider[]
      ): AuthProvider[] => {
        const active = candidates.filter((p) => p.isConfigured());
        if (config.enabled && active.length === 0) {
          throw new Error(
            'AUTH_ENABLED=true but no login method is configured (set AUTH_USERS)',
          );
        }
        return active;
      },
    },
    RevocationService,
    SessionService,
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
  exports: [SessionService, AuthConfigService],
})
export class AuthModule {}
