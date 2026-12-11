import { Controller, Get, Res, Req, Next } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { join } from 'path';
import { PUBLIC_PATH } from './config/public-path';
import { Public } from './auth/auth.guard';

// Health check and the SPA shell (incl. the login page) must be reachable
// without a session; API routes are protected by the global AuthGuard.
@Public()
@Controller()
export class AppController {
  @Get('health')
  health() {
    return { status: 'ok', timestamp: new Date().toISOString() };
  }

  // Catch-all route for SPA - serve index.html for all non-API routes
  @Get('*')
  serveSPA(@Req() req: Request, @Res() res: Response, @Next() next: NextFunction) {
    // Skip for API routes - let them 404 properly
    if (req.path.startsWith('/api/')) {
      return next();
    }
    // A path that looks like a file (/assets/x.js, /favicon.ico, ...) and was not
    // found by the static handler must 404. Answering with index.html (200,
    // text/html) makes browsers fail with a MIME error, and a CDN may cache that
    // HTML under the asset URL.
    if (req.path.startsWith('/assets/') || /\.[a-z0-9]+$/i.test(req.path)) {
      res.status(404).set('Cache-Control', 'no-store').type('text/plain').send('Not found');
      return;
    }
    // The shell must always be revalidated so it never points at stale asset hashes.
    res.set('Cache-Control', 'no-cache');
    res.sendFile(join(PUBLIC_PATH, 'index.html'));
  }
}
