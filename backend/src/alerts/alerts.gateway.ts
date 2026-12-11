import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
} from '@nestjs/websockets';
import { Logger, Inject, forwardRef, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Server, Socket } from 'socket.io';
import { DisplayAlert } from './grafana.service';
import { AlertsService } from './alerts.service';
import { getDefaultSettings } from '../config/default-settings';
import { SessionService } from '../auth/session.service';
import { AuthConfigService } from '../auth/auth-config.service';
import { parseCorsOrigins } from '../config/cors';

// How often open sockets are checked for an expired session.
const SESSION_SWEEP_MS = 60 * 1000;
/** Distinct rejected origins remembered for the once-per-origin warning. */
const MAX_WARNED_ORIGINS = 100;

export type SessionEndReason = 'revoked' | 'expired';

@WebSocketGateway({
  cors: {
    origin: '*',
  },
})
export class AlertsGateway
  implements
    OnGatewayInit,
    OnGatewayConnection,
    OnGatewayDisconnect,
    OnModuleDestroy
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(AlertsGateway.name);
  private readonly allowedOrigins: Set<string>;
  private readonly warnedOrigins = new Set<string>();
  private sweepTimer?: NodeJS.Timeout;
  private unsubscribe?: () => void;

  constructor(
    @Inject(forwardRef(() => AlertsService))
    private alertsService: AlertsService,
    private readonly sessions: SessionService,
    private readonly authConfig: AuthConfigService,
    config: ConfigService,
  ) {
    // Same parsing as the HTTP CORS setup in app-setup.ts.
    this.allowedOrigins = new Set(
      parseCorsOrigins(config.get<string>('CORS_ORIGIN', ''))
        .filter((o) => o !== '*')
        .map((o) => normalizeOrigin(o) ?? o),
    );
  }

  afterInit(server: Server) {
    // Authenticate at the handshake. The browser sends the session cookie with
    // it because the socket is same-origin. A rejected client receives
    // `connect_error` with message 'unauthorized'.
    server.use((socket, next) => {
      if (!this.sessions.enabled) return next();
      // CORS does not apply to websocket handshakes and the browser sends the
      // session cookie along, so check the Origin ourselves (see isOriginAllowed).
      if (
        this.authConfig.wsOriginCheck &&
        !this.isOriginAllowed(socket.handshake.headers)
      ) {
        return next(new Error('unauthorized'));
      }
      const session = this.sessions.resolveSession(socket.handshake.headers.cookie);
      if (!session) return next(new Error('unauthorized'));
      socket.data.user = session.user;
      socket.data.sid = session.sid;
      socket.data.expiresAt = session.expiresAt;
      next();
    });

    if (this.sessions.enabled) {
      // Logout closes that session's sockets right away; the sweep below
      // closes sockets whose session ran out (or was revoked on a path that
      // didn't notify us, e.g. loaded from the revocation file). The client
      // gets `sessionEnded` first and is expected to re-check its session and
      // reconnect (an expired token may have been renewed over HTTP meanwhile).
      this.unsubscribe = this.sessions.onRevoked((sid) =>
        this.disconnectWhere((socket) =>
          socket.data.sid === sid ? 'revoked' : null,
        ),
      );
      this.sweepTimer = setInterval(
        () => this.disconnectWhere((socket) => this.sessionEndReason(socket)),
        SESSION_SWEEP_MS,
      );
      this.sweepTimer.unref();
    }
    this.logger.log('WebSocket Gateway initialized');
  }

  onModuleDestroy() {
    clearInterval(this.sweepTimer);
    this.unsubscribe?.();
  }

  handleConnection(client: Socket) {
    this.logger.log(`Client connected: ${client.id}`);
    // Send default settings to newly connected client
    this.sendDefaultSettings(client);
    // Send current alerts to newly connected client
    this.sendInitialAlerts(client);
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  @SubscribeMessage('getAlerts')
  async handleGetAlerts(client: Socket) {
    try {
      const alerts = await this.alertsService.getAlerts();
      client.emit('alerts', alerts);
    } catch (error) {
      client.emit('error', { message: 'Failed to fetch alerts' });
    }
  }

  @SubscribeMessage('getSettings')
  handleGetSettings(client: Socket) {
    this.sendDefaultSettings(client);
  }

  broadcastAlerts(alerts: DisplayAlert[]) {
    this.server.emit('alerts', alerts);
  }

  broadcastError(message: string) {
    this.server.emit('error', { message });
  }

  private sessionEndReason(socket: Socket): SessionEndReason | null {
    const sid: string = socket.data.sid;
    if (this.sessions.isRevoked(sid)) return 'revoked';
    // The cookie is renewed over HTTP while the socket stays open, so prefer
    // the newest expiry this instance has seen for the session. The handshake
    // cookie itself never changes, so re-reading it would not tell more. A
    // renewal handled by another replica is not visible here: the socket is
    // closed at the original expiry and the client reconnects with its new cookie.
    const expiresAt = Math.max(
      socket.data.expiresAt ?? 0,
      this.sessions.expiryOf(sid) ?? 0,
    );
    return expiresAt <= Date.now() ? 'expired' : null;
  }

  private disconnectWhere(
    reasonOf: (socket: Socket) => SessionEndReason | null,
  ) {
    for (const socket of this.server.sockets.sockets.values()) {
      const reason = reasonOf(socket);
      if (!reason) continue;
      this.logger.log(`Closing socket ${socket.id}: session ${reason}`);
      socket.emit('sessionEnded', { reason });
      socket.disconnect(true);
    }
  }

  /**
   * Websocket handshakes carry the session cookie and are not subject to CORS.
   * SameSite=Lax already keeps the cookie off cross-site handshakes; this
   * check adds defence against *same-site* pages (e.g. a sibling subdomain)
   * opening a socket with the user's cookie. Accepted: no Origin header (not a
   * browser), an origin listed in CORS_ORIGIN, a localhost origin (development),
   * or an origin whose host is the one the request was addressed to (Host or
   * X-Forwarded-Host, with or without the default port, case-insensitive).
   * Rejections are logged once per distinct origin.
   */
  private isOriginAllowed(
    headers: Record<string, string | string[] | undefined>,
  ): boolean {
    const origin = headers.origin;
    if (typeof origin !== 'string') return true; // not a browser

    const url = parseUrl(origin);
    const normalized = url?.origin;
    if (
      (normalized && this.allowedOrigins.has(normalized)) ||
      this.allowedOrigins.has(origin)
    ) {
      return true;
    }
    if (url) {
      if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return true;
      const originPort = Number(url.port) || defaultPort(url.protocol);
      for (const name of ['x-forwarded-host', 'host']) {
        const raw = headers[name];
        const values = (Array.isArray(raw) ? raw.join(',') : raw ?? '').split(',');
        for (const value of values) {
          const host = parseHost(value);
          if (!host || host.hostname !== url.hostname) continue;
          // No port in the header means the scheme's default port.
          if (host.port === null ? [80, 443].includes(originPort) : host.port === originPort) {
            return true;
          }
        }
      }
    }

    this.warnRejectedOrigin(origin, headers);
    return false;
  }

  private warnRejectedOrigin(
    origin: string,
    headers: Record<string, string | string[] | undefined>,
  ) {
    const key = origin.slice(0, 200);
    if (this.warnedOrigins.has(key)) return;
    if (this.warnedOrigins.size >= MAX_WARNED_ORIGINS) this.warnedOrigins.clear();
    this.warnedOrigins.add(key);
    const show = (value: string | string[] | undefined) =>
      JSON.stringify(String(value ?? '').slice(0, 200)); // quoted: no log injection
    this.logger.warn(
      `Rejected websocket handshake: Origin ${show(origin)} does not match Host ${show(headers.host)}` +
        ` / X-Forwarded-Host ${show(headers['x-forwarded-host'])}. ` +
        'If this is your dashboard behind a proxy, make the proxy pass the original Host, add the ' +
        'origin to CORS_ORIGIN, or set AUTH_WS_ORIGIN_CHECK=false. (Logged once per origin.)',
    );
  }

  private sendDefaultSettings(client: Socket) {
    const settings = getDefaultSettings();
    client.emit('defaultSettings', settings);
  }

  private async sendInitialAlerts(client: Socket) {
    try {
      const alerts = await this.alertsService.getAlerts();
      client.emit('alerts', alerts);
    } catch (error) {
      client.emit('error', { message: 'Failed to fetch initial alerts' });
    }
  }
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function normalizeOrigin(value: string): string | null {
  return parseUrl(value)?.origin ?? null;
}

function defaultPort(protocol: string): number {
  return protocol === 'https:' || protocol === 'wss:' ? 443 : 80;
}

/** Splits a Host header value into lower-case hostname and optional port. */
function parseHost(value: string): { hostname: string; port: number | null } | null {
  const url = parseUrl(`http://${value.trim()}`);
  if (!url || !url.hostname) return null;
  // WHATWG URL drops the port if it is the http default (80), so read it off the text.
  const match = /:(\d+)$/.exec(value.trim());
  return { hostname: url.hostname, port: match ? Number(match[1]) : null };
}
