import { ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AuthConfigService } from './auth/auth-config.service';
import { join } from 'path';
import { corsOriginOption } from './config/cors';

/**
 * Express-level settings shared by main.ts and the in-process tests
 * (everything that does not need a listening socket).
 */
export function configureApp(app: NestExpressApplication): void {
  const configService = app.get(ConfigService);
  const authConfig = app.get(AuthConfigService);

  // Hides the "Express" fingerprint header; harmless hardening, unrelated to login.
  app.disable('x-powered-by');

  // Express `trust proxy` is global: besides req.ip (login rate limit) it also
  // drives req.protocol / req.secure (cookie `Secure` flag) and req.hostname.
  // See docs/AUTHENTICATION.md before using `true`.
  if (authConfig.trustProxy !== undefined) {
    app.set('trust proxy', authConfig.trustProxy);
  }

  // Enable CORS for frontend (development). A comma separated list is
  // accepted, as in the websocket Origin check; "*" keeps allowing everything.
  app.enableCors({
    origin: corsOriginOption(configService.get<string>('CORS_ORIGIN', '*')),
    credentials: true,
  });

  // Run onModuleDestroy hooks on SIGTERM/SIGINT (e.g. flush the revocation file).
  app.enableShutdownHooks();
}

/**
 * Serves the built frontend with cache headers that stay safe behind a CDN:
 * - /assets/* are content-hashed, so they may be cached for a long time;
 * - everything else (index.html, ...) must be revalidated, otherwise a cached
 *   page keeps pointing at asset hashes that a newer image no longer contains.
 * Missing files are answered with a real 404 by AppController, never with the
 * index.html fallback (a CDN could cache that HTML under a .js/.css URL).
 */
export function configureStaticAssets(app: NestExpressApplication, publicPath: string): void {
  const assetsPath = join(publicPath, 'assets') + '/';
  app.useStaticAssets(publicPath, {
    setHeaders: (res, filePath) => {
      res.setHeader(
        'Cache-Control',
        filePath.startsWith(assetsPath) ? 'public, max-age=31536000, immutable' : 'no-cache',
      );
    },
  });
}
